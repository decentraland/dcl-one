use super::*;
use crate::market::tests::support::state_with_empty_readers;
use sqlx::{PgConnection, PgPool};

async fn admit_mirror_profiles(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO shop.mirror_state (mirror,network,source_url,last_complete_pass_at)
        SELECT m,n,'test',timezone('UTC',now()) FROM unnest(ARRAY['collections','items']) m
        CROSS JOIN unnest(ARRAY['ethereum','matic']) n",
    )
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn ranked_profiles_releases_a_blocked_preflight_connection() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let state = state_with_empty_readers(Some(pool.clone())).await;
    admit_mirror_profiles(&pool).await;
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_projection IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    assert!(
        ranked_profiles(&state, "mirror", &["missing".to_string()])
            .await
            .is_none()
    );
    // The blocker still owns one connection. The seek must release the other.
    tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query("SELECT 1").execute(&pool),
    )
    .await
    .expect("seek released its backend")
    .unwrap();
    lock.rollback().await.unwrap();
    assert_eq!(
        ranked_profiles(&state, "mirror", &["missing".to_string()]).await,
        Some(HashMap::new()),
        "the same page can seek immediately after its deadline"
    );
}

#[tokio::test]
async fn ranked_profiles_can_seek_immediately_after_a_source_handover() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let state = state_with_empty_readers(Some(pool.clone())).await;
    admit_mirror_profiles(&pool).await;
    let addresses = ["missing".to_string()];
    assert!(
        ranked_profiles(&state, "index:ethereum|index:matic", &addresses)
            .await
            .is_none()
    );
    assert_eq!(
        ranked_profiles(&state, "mirror", &addresses).await,
        Some(HashMap::new())
    );
}

#[tokio::test]
async fn concurrent_ranked_profiles_share_one_admitted_read() {
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    let state = state_with_empty_readers(Some(pool.clone())).await;
    admit_mirror_profiles(&pool).await;
    let held = pool.acquire().await.unwrap();
    let ids = ["missing".to_string()];
    let leader = ranked_profiles(&state, "mirror", &ids);
    let follower = ranked_profiles(&state, "mirror", &ids);
    tokio::pin!(leader, follower);
    assert!(futures::poll!(&mut leader).is_pending());
    assert!(futures::poll!(&mut follower).is_pending());
    drop(held);
    assert_eq!(leader.await, Some(HashMap::new()));

    // Occupy the only connection. The overlapping caller can finish only
    // from the leader's result. It cannot run another preflight.
    let _held = pool.acquire().await.unwrap();
    assert_eq!(follower.await, Some(HashMap::new()));
}

#[tokio::test]
async fn ranked_profiles_keep_the_reader_when_the_first_caller_disconnects() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let state = state_with_empty_readers(Some(pool.clone())).await;
    admit_mirror_profiles(&pool).await;
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE content.active_pointers IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();

    let caller_state = Arc::clone(&state);
    let first =
        tokio::spawn(
            async move { ranked_profiles(&caller_state, "mirror", &["missing".into()]).await },
        );
    wait_for_locked_profile(&mut lock).await;

    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert!(
        state.readers.ranked_profile_reader.try_lock().is_err(),
        "the database still has the first read"
    );
    let ids = ["missing".into()];
    let follower = ranked_profiles(&state, "mirror", &ids);
    tokio::pin!(follower);
    assert!(futures::poll!(&mut follower).is_pending());
    lock.rollback().await.unwrap();
    assert_eq!(follower.await, Some(HashMap::new()));
}

async fn wait_for_locked_profile(c: &mut PgConnection) {
    tokio::time::timeout(DIRECTORY_WAIT, async {
        while !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname=current_database())
             AND relation = 'content.active_pointers'::regclass)",
        )
        .fetch_one(&mut *c)
        .await
        .unwrap()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the first caller reached the locked SELECT");
}

#[tokio::test]
async fn ranked_profiles_wake_a_same_page_follower_ahead_of_an_unrelated_page() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    admit_mirror_profiles(&pool).await;
    let state = state_with_empty_readers(Some(pool.clone())).await;
    let mut profile_lock = pool.begin().await.unwrap();
    let mut gate_lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE content.active_pointers IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *profile_lock)
        .await
        .unwrap();
    let a = ["a".to_string()];
    let b = ["b".to_string()];
    let first = ranked_profiles(&state, "mirror", &a);
    tokio::pin!(first);
    assert!(futures::poll!(&mut first).is_pending());
    wait_for_locked_profile(&mut profile_lock).await;

    let unrelated = ranked_profiles(&state, "mirror", &b);
    let same_page = ranked_profiles(&state, "mirror", &a);
    tokio::pin!(unrelated, same_page);
    assert!(futures::poll!(&mut unrelated).is_pending());
    assert!(futures::poll!(&mut same_page).is_pending());
    // A already passed this gate. B will block here as soon as A publishes.
    let (release, acquire) = tokio::join!(
        profile_lock.rollback(),
        sqlx::query("LOCK TABLE shop.collection_projection IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *gate_lock)
    );
    release.unwrap();
    acquire.unwrap();
    assert_eq!(first.await, Some(HashMap::new()));
    assert!(futures::poll!(&mut unrelated).is_pending());
    assert_eq!(same_page.await, Some(HashMap::new()));
    gate_lock.rollback().await.unwrap();
    assert_eq!(unrelated.await, Some(HashMap::new()));
}

async fn relay_replies(
    client: tokio::net::TcpStream,
    server: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    mut pause: tokio::sync::watch::Receiver<bool>,
    stalled: tokio::sync::oneshot::Sender<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut client_in, mut client_out) = client.into_split();
    let (mut server_in, mut server_out) = tokio::io::split(server);
    let replies = async {
        let mut stalled = Some(stalled);
        let mut bytes = [0; 8192];
        loop {
            let count = server_in.read(&mut bytes).await?;
            if count == 0 {
                return Ok::<_, std::io::Error>(());
            }
            if *pause.borrow_and_update() {
                if let Some(ack) = stalled.take() {
                    let _ = ack.send(());
                }
                if pause.wait_for(|hold| !hold).await.is_err() {
                    return Ok(());
                }
            }
            client_out.write_all(&bytes[..count]).await?;
        }
    };
    let _ = tokio::join!(tokio::io::copy(&mut client_in, &mut server_out), replies);
}

#[tokio::test]
async fn ranked_profiles_discard_a_stalled_reply_and_recover_on_another_connection() {
    use sqlx::ConnectOptions;
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    use tokio::net::{TcpListener, TcpStream};
    let Some(observer) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    admit_mirror_profiles(&observer).await;
    let target = observer.connect_options();
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let mut url = target.to_url_lossy();
    url.set_host(Some("127.0.0.1")).unwrap();
    url.set_port(Some(listener.local_addr().unwrap().port()))
        .unwrap();
    let (pause, hold) = tokio::sync::watch::channel(false);
    let (stalled, observed) = tokio::sync::oneshot::channel();
    let upstream = Arc::clone(&target);
    // Only the first pool connection uses the relay. Replacement connections
    // use the ordinary scratch database, with the same one-connection limit.
    let relay = tokio::spawn(async move {
        let (client, _) = listener.accept().await.unwrap();
        #[cfg(unix)]
        if let Some(dir) = upstream
            .get_socket()
            .map(std::path::PathBuf::as_path)
            .or_else(|| {
                upstream
                    .get_host()
                    .starts_with('/')
                    .then(|| std::path::Path::new(upstream.get_host()))
            })
        {
            let server = tokio::net::UnixStream::connect(
                dir.join(format!(".s.PGSQL.{}", upstream.get_port())),
            )
            .await
            .unwrap();
            return relay_replies(client, server, hold, stalled).await;
        }
        let server = TcpStream::connect((upstream.get_host(), upstream.get_port()))
            .await
            .unwrap();
        relay_replies(client, server, hold, stalled).await;
    });
    let pool: PgPool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(PgConnectOptions::from_url(&url).unwrap())
        .await
        .unwrap();
    let state = state_with_empty_readers(Some(pool.clone())).await;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&pool)
        .await
        .unwrap();
    // Prepare the actual SQL before taking the lock, so the paused response
    // belongs to execution and cannot be a statement-description round trip.
    sqlx::query(include_str!("../ranked_profiles.sql"))
        .bind(Vec::<String>::new())
        .fetch_all(&pool)
        .await
        .unwrap();
    pool.set_connect_options((*target).clone());
    let mut lock = observer.begin().await.unwrap();
    sqlx::query("LOCK TABLE content.active_pointers IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let ids = ["first".into()];
    let request = ranked_profiles(&state, "mirror", &ids);
    tokio::pin!(request);
    assert!(futures::poll!(&mut request).is_pending());
    wait_for_locked_profile(&mut lock).await;
    pause.send_replace(true);
    lock.rollback().await.unwrap();
    tokio::time::timeout(DIRECTORY_WAIT, observed)
        .await
        .unwrap()
        .unwrap();
    let idle: bool = sqlx::query_scalar("SELECT state='idle in transaction' AND query LIKE '%ens_subdomain%' FROM pg_stat_activity WHERE pid=$1")
        .bind(pid).fetch_one(&observer).await.unwrap();
    assert!(
        idle,
        "the server completed the SELECT; its reply is still on the relay"
    );
    assert_eq!(request.await, None);
    assert_eq!(
        ranked_profiles(&state, "mirror", &["other".into()]).await,
        Some(HashMap::new())
    );
    let next_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_ne!(pid, next_pid);
    assert!(
        state
            .readers
            .ranked_profiles
            .get_fresh(&("mirror".into(), ids.to_vec()))
            .is_none()
    );
    relay.abort();
    let _ = relay.await;
}
