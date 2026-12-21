//! Each voice-capable process renews one generation. Both Social protocols
//! register immutable tokens before admission. A lost database connection
//! never proves a wallet went offline.
use super::context::Context;
use crate::comms::gatekeeper::voice::db::{PrivateVoiceChatRow, voice_row};
use crate::shared::rpc::ws::SocketClose;
use sqlx::{Connection, PgConnection, PgPool, Postgres, Transaction};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::time::Instant;
use uuid::Uuid;

const STOP_AFTER: Duration = Duration::from_secs(110);
const PERIOD: Duration = Duration::from_secs(30);
const CLEANUP_BATCH: usize = 1024;
const RELEASE_TIMEOUT: Duration = Duration::from_secs(2);
const DB_TIMEOUT: Duration = Duration::from_secs(5);
const PRESENCE_LOCK_MS: i32 = 500;
// Allow one blocked 500 ms wait (e.g. on the call row) and rollback
// while a release holds our generation lock. Multiple waits across
// generations can still time out and trigger a heartbeat retry.
const RENEWAL_LOCK_MS: i32 = 1_000;

#[derive(Default)]
pub(super) struct Presence {
    start: tokio::sync::Mutex<()>,
    state: parking_lot::Mutex<State>,
    wake: tokio::sync::Notify,
}

#[derive(Default)]
struct State {
    draining: bool,
    current: Option<Generation>,
}

struct Generation {
    id: Uuid,
    confirmed: Instant,
    sockets: HashMap<Uuid, Weak<SocketClose>>,
    abandoned: VecDeque<Uuid>,
}

impl State {
    fn live(&mut self) -> Option<&mut Generation> {
        if self
            .current
            .as_ref()
            .is_some_and(|g| g.confirmed.elapsed() >= STOP_AFTER)
        {
            self.fence();
        }
        self.current.as_mut()
    }

    fn fence(&mut self) {
        if let Some(generation) = self.current.take() {
            for close in generation.sockets.values().filter_map(Weak::upgrade) {
                if !close.is_ended() {
                    dcl_metrics::counter!("social_voice_presence_closes_total").increment(1);
                    close.end(1013, "Voice presence unavailable");
                }
            }
        }
    }
}

fn unavailable() -> sqlx::Error {
    sqlx::Error::Protocol("Social voice generation unavailable".into())
}

// A cancelled operation may have an unanswered PostgreSQL message. The
// normal pool return path pings that transport and could hold the permit
// until TCP times out. Disconnect only the socket operation we cancelled.
struct SocketConnection(Option<sqlx::pool::PoolConnection<Postgres>>);

impl Drop for SocketConnection {
    fn drop(&mut self) {
        if let Some(connection) = self.0.take() {
            drop(connection.detach());
            crate::metrics::VOICE_CONNECTION_DETACHES
                .handle([])
                .increment(1);
        }
    }
}

async fn socket_io<T>(
    pool: &PgPool,
    operation: impl AsyncFnOnce(&mut PgConnection) -> sqlx::Result<T>,
) -> sqlx::Result<T> {
    let mut connection = SocketConnection(Some(pool.acquire().await?));
    let result = operation(connection.0.as_mut().expect("connection just acquired")).await;
    // Completed operations, including server error replies, reuse the pool.
    drop(connection.0.take());
    result
}

impl Presence {
    pub(super) fn drain(&self) {
        self.state.lock().draining = true;
    }

    // Only generation creation serializes admission. Never hold the local
    // state lock during a pool wait, transaction or shutdown.
    async fn reserve(
        &self,
        pool: &PgPool,
        token: Uuid,
        close: &Arc<SocketClose>,
    ) -> sqlx::Result<Uuid> {
        let _start = self.start.lock().await;
        {
            let mut state = self.state.lock();
            if state.draining || close.is_ended() {
                return Err(unavailable());
            }
            if let Some(g) = state.live()
                && (!g.sockets.is_empty()
                    || !g.abandoned.is_empty()
                    || g.confirmed.elapsed() < PERIOD)
            {
                // Only existing reservations can add to a full backlog.
                // Never discard an unknown token to make room for another.
                if g.abandoned.len() >= CLEANUP_BATCH {
                    return Err(unavailable());
                }
                if g.sockets.is_empty() {
                    self.wake.notify_one();
                }
                g.sockets.insert(token, Arc::downgrade(close));
                return Ok(g.id);
            }
        }
        let id = Uuid::new_v4();
        let confirmed = Instant::now();
        socket_io(pool, async |connection| {
            let mut tx = configure_presence(connection.begin().await?, PRESENCE_LOCK_MS).await?;
            sqlx::query(
                "INSERT INTO social.voice_generation(id,valid_until)
                VALUES ($1,timezone('UTC',clock_timestamp()) + interval '2 minutes')",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await
        })
        .await?;
        let mut state = self.state.lock();
        if state.draining || close.is_ended() || confirmed.elapsed() >= STOP_AFTER {
            return Err(unavailable());
        }
        state.current = Some(Generation {
            id,
            confirmed,
            sockets: HashMap::from([(token, Arc::downgrade(close))]),
            abandoned: VecDeque::new(),
        });
        self.wake.notify_one();
        Ok(id)
    }

    fn current(&self, id: Uuid) -> bool {
        let mut state = self.state.lock();
        !state.draining && state.live().is_some_and(|g| g.id == id)
    }
}

pub(super) struct Membership {
    address: String,
    token: Uuid,
    generation: Uuid,
    commit_started: bool,
    ctx: Context,
}

impl Drop for Membership {
    fn drop(&mut self) {
        // Also covers ambiguous commit, aborted upgrade and failed release.
        // Only a verified release may cancel a call. The heartbeat removes
        // abandoned registrations without inferring a disconnect.
        let presence = &self.ctx.0.voice_presence;
        let mut state = presence.state.lock();
        if let Some(g) = &mut state.current
            && g.id == self.generation
            && g.sockets.remove(&self.token).is_some()
            && self.commit_started
        {
            g.abandoned.push_back(self.token);
            if g.abandoned.len() == CLEANUP_BATCH {
                presence.wake.notify_one();
            }
        }
    }
}

// A client deadline cannot release server locks on a stalled connection.
// Only tighten disabled or looser limits, and only for this transaction.
async fn cap_presence_waits(tx: &mut Transaction<'_, Postgres>, lock_ms: i32) -> sqlx::Result<()> {
    sqlx::query(
        "SELECT set_config(setting, cap_ms::text || 'ms', true)
         FROM (VALUES ('lock_timeout', $1::integer),
                      ('statement_timeout', 1500),
                      ('idle_in_transaction_session_timeout', 2000)) AS limits(setting, cap_ms)
         WHERE current_setting(setting)::interval = interval '0'
            OR current_setting(setting)::interval > cap_ms * interval '1 ms'",
    )
    .bind(lock_ms)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn begin_presence(pool: &PgPool) -> sqlx::Result<Transaction<'static, Postgres>> {
    configure_presence(pool.begin().await?, PRESENCE_LOCK_MS).await
}

async fn configure_presence(
    mut tx: Transaction<'_, Postgres>,
    lock_ms: i32,
) -> sqlx::Result<Transaction<'_, Postgres>> {
    sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        .execute(&mut *tx)
        .await?;
    cap_presence_waits(&mut tx, lock_ms).await?;
    Ok(tx)
}

async fn serialized<'a>(
    tx: Transaction<'a, Postgres>,
    wallet: &str,
) -> sqlx::Result<Transaction<'a, Postgres>> {
    let mut tx = configure_presence(tx, PRESENCE_LOCK_MS).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || $1))")
        .bind(wallet)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

// Single and batch paths must hash exactly the same canonical UUID.
macro_rules! generation_key {
    ($id:literal) => {
        concat!(
            "hashtextextended('social.voice_generation:' || ",
            $id,
            "::text,0)"
        )
    };
}

async fn lock_generation_exclusive(
    tx: &mut Transaction<'_, Postgres>,
    id: Uuid,
) -> sqlx::Result<()> {
    sqlx::query(concat!(
        "SELECT pg_advisory_xact_lock(",
        generation_key!("$1::uuid"),
        ")"
    ))
    .bind(id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn lock_generation_shared(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> sqlx::Result<()> {
    sqlx::query(concat!(
        "SELECT pg_advisory_xact_lock_shared(",
        generation_key!("$1::uuid"),
        ")"
    ))
    .bind(id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn clean_expired(pool: &PgPool) -> sqlx::Result<()> {
    let mut tx = begin_presence(pool).await?;
    // Limit candidates before taking locks. Skip a busy generation and
    // recheck on the next sweep. Read its owners in a fresh snapshot so a
    // concurrent admission that just committed cannot lose its generation.
    let candidates: Vec<Uuid> = sqlx::query_scalar(concat!(
        "SELECT id FROM (
             SELECT id FROM social.voice_generation
             WHERE valid_until <= timezone('UTC',now()) LIMIT 32
         ) candidates
         WHERE pg_try_advisory_xact_lock(",
        generation_key!("id"),
        ")"
    ))
    .fetch_all(&mut *tx)
    .await?;
    if candidates.is_empty() {
        // No locks were taken. Reuse the transaction on ordinary sweeps.
        return clean_tokens(tx, &[]).await;
    }
    let expired: Vec<Uuid> = sqlx::query_scalar(
        "WITH expired AS (
             SELECT id FROM social.voice_generation
             WHERE id=ANY($1) AND valid_until <= timezone('UTC',now())
         ), retired AS (
             DELETE FROM social.voice_generation g WHERE id IN (SELECT id FROM expired)
               AND NOT EXISTS (SELECT 1 FROM social.voice_socket_owner WHERE generation=g.id)
         )
         SELECT id FROM expired",
    )
    .bind(&candidates)
    .fetch_all(&mut *tx)
    .await?;
    // Expired generations cannot renew or admit new tokens. Release their
    // locks before scanning legacy deadlines and cascading token deletes.
    tx.commit().await?;
    clean_tokens(begin_presence(pool).await?, &expired).await
}

async fn clean_tokens(mut tx: Transaction<'_, Postgres>, expired: &[Uuid]) -> sqlx::Result<()> {
    sqlx::query(
        "DELETE FROM social.voice_socket WHERE token IN (
             SELECT token FROM social.voice_socket
             WHERE valid_until <= timezone('UTC',now())
                OR token IN (SELECT token FROM social.voice_socket_owner
                             WHERE generation=ANY($1))
             LIMIT 1024 FOR UPDATE SKIP LOCKED
         )",
    )
    .bind(expired)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

async fn renew(pool: &PgPool, id: Uuid, abandoned: &[Uuid]) -> sqlx::Result<bool> {
    socket_io(pool, async |connection| {
        renew_generation(connection, id, abandoned).await
    })
    .await
}

async fn renew_generation(
    connection: &mut PgConnection,
    id: Uuid,
    abandoned: &[Uuid],
) -> sqlx::Result<bool> {
    let mut tx = configure_presence(connection.begin().await?, RENEWAL_LOCK_MS).await?;
    // An exclusive advisory waiter queues ahead of later shared requests.
    // Read the deadline only after all in-flight admissions have committed.
    lock_generation_exclusive(&mut tx, id).await?;
    if sqlx::query(
        "UPDATE social.voice_generation
        SET valid_until=timezone('UTC',clock_timestamp()) + interval '2 minutes'
        WHERE id=$1 AND valid_until > timezone('UTC',clock_timestamp())",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        != 1
    {
        return Ok(false);
    }
    if !abandoned.is_empty() {
        // Keep token cleanup on the ordinary lock budget.
        cap_presence_waits(&mut tx, PRESENCE_LOCK_MS).await?;
        sqlx::query(
            "DELETE FROM social.voice_socket s USING social.voice_socket_owner o
            WHERE s.token=o.token AND o.generation=$1 AND o.token=ANY($2)",
        )
        .bind(id)
        .bind(abandoned)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

impl Context {
    pub(super) async fn enter_voice_presence(
        &self,
        wallet: &str,
        close: &Arc<SocketClose>,
    ) -> sqlx::Result<Option<Membership>> {
        if !self.voice().is_configured() {
            return Ok(None);
        }
        tokio::time::timeout(DB_TIMEOUT, self.register(wallet, close))
            .await
            .map_err(|_| unavailable())?
            .map(Some)
    }

    async fn register(&self, wallet: &str, close: &Arc<SocketClose>) -> sqlx::Result<Membership> {
        let address = wallet.to_lowercase();
        let token = Uuid::new_v4();
        let presence = &self.0.voice_presence;
        let generation = presence.reserve(self.db().pool(), token, close).await?;
        let mut membership = Membership {
            commit_started: false,
            address,
            token,
            generation,
            ctx: self.clone(),
        };
        socket_io(self.db().pool(), async |connection| {
            let mut tx = serialized(connection.begin().await?, &membership.address).await?;
            lock_generation_shared(&mut tx, generation).await?;
            // Legacy owners still read valid_until, so they see every new token
            // as a peer until it is removed. New readers check the owner row.
            if sqlx::query(
                "WITH admitted AS (
                   INSERT INTO social.voice_socket(token,address,valid_until)
                   SELECT $1,$2,'infinity' FROM social.voice_generation
                   WHERE id=$3 AND valid_until > timezone('UTC',clock_timestamp())
                   RETURNING token
                )
                INSERT INTO social.voice_socket_owner(token,generation) SELECT token,$3 FROM admitted",
            )
            .bind(token)
            .bind(&membership.address)
            .bind(generation)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                != 1
            {
                // A successful query with no owner is definitive. Stop that
                // generation immediately, even when its heartbeat was idle.
                let mut state = presence.state.lock();
                if state.current.as_ref().is_some_and(|g| g.id == generation) {
                    state.fence();
                }
                return Err(unavailable());
            }
            // Earlier failures roll back with the transaction. Once commit
            // starts we must account for a lost acknowledgement.
            membership.commit_started = true;
            tx.commit().await
        })
        .await?;
        if !presence.current(generation) || close.is_ended() {
            return Err(unavailable());
        }
        Ok(membership)
    }

    pub(super) async fn leave_voice_presence(&self, membership: Option<Membership>) {
        let Some(membership) = membership else { return };
        match membership.release().await {
            Ok(Some(call)) => self.notify_disconnected(&call, &membership.address).await,
            Ok(None) => (),
            Err(error) => tracing::warn!(%error,"could not verify final Social disconnect"),
        }
    }

    pub(super) async fn maintain_voice_presence(&self) {
        let presence = &self.0.voice_presence;
        let mut retry = None;
        let mut draining = None;
        loop {
            let work = {
                let mut state = presence.state.lock();
                state
                    .live()
                    .filter(|g| !g.sockets.is_empty() || !g.abandoned.is_empty())
                    .map(|g| (g.id, g.confirmed, g.abandoned.len()))
            };
            let Some((id, confirmed, queued)) = work else {
                presence.wake.notified().await;
                continue;
            };
            let deadline = confirmed + STOP_AFTER;
            // Once a full batch blocks admission, drain through the tail
            // without a 30-second pause per batch. Never skip failure backoff.
            if queued >= CLEANUP_BATCH {
                draining = Some(id);
            }
            if let Some((_, at)) = retry.take().filter(|(owner, _)| *owner == id) {
                tokio::time::sleep_until(deadline.min(at)).await;
            } else if draining != Some(id) || queued == 0 {
                draining = None;
                tokio::select! {
                    _ = tokio::time::sleep_until((confirmed + PERIOD).min(deadline)) => {}
                    _ = presence.wake.notified() => continue,
                }
            }
            let abandoned = {
                let mut state = presence.state.lock();
                let Some(g) = state.live().filter(|g| g.id == id) else {
                    continue;
                };
                if g.sockets.is_empty() && g.abandoned.is_empty() {
                    continue;
                }
                // Flush a partial tail once. Ongoing low-rate churn must
                // not turn a completed recovery into continuous polling.
                if g.abandoned.len() < CLEANUP_BATCH {
                    draining = None;
                }
                g.abandoned
                    .iter()
                    .take(CLEANUP_BATCH)
                    .copied()
                    .collect::<Vec<_>>()
            };
            let started = Instant::now();
            let result = tokio::time::timeout_at(
                deadline.min(started + DB_TIMEOUT),
                renew(self.db().pool(), id, &abandoned),
            )
            .await;
            let mut state = presence.state.lock();
            let Some(g) = state.live().filter(|g| g.id == id) else {
                continue;
            };
            match result {
                Ok(Ok(true)) => {
                    g.confirmed = started;
                    g.abandoned.drain(..abandoned.len());
                }
                Ok(Ok(false)) => state.fence(),
                _ => {
                    dcl_metrics::counter!("social_voice_presence_renewal_failures_total")
                        .increment(1);
                    tracing::warn!("Social generation renewal unavailable");
                    retry = Some((id, Instant::now() + Duration::from_secs(3)));
                }
            }
        }
    }
}

impl Membership {
    fn still_owned(&self) -> bool {
        self.ctx
            .0
            .voice_presence
            .state
            .lock()
            .live()
            .is_some_and(|g| g.id == self.generation && g.sockets.contains_key(&self.token))
    }

    async fn release(&self) -> sqlx::Result<Option<PrivateVoiceChatRow>> {
        self.release_with_timeouts(RELEASE_TIMEOUT, DB_TIMEOUT)
            .await
    }

    async fn release_with_timeouts(
        &self,
        prepare_timeout: Duration,
        commit_timeout: Duration,
    ) -> sqlx::Result<Option<PrivateVoiceChatRow>> {
        // A fenced generation can shed thousands of sockets at once.
        if !self.still_owned() {
            return Ok(None);
        }
        let deadline = Instant::now() + prepare_timeout;
        let timed_out = |_| sqlx::Error::Protocol("Social voice release timed out".into());
        let acquired = tokio::time::timeout_at(deadline, self.ctx.db().pool().acquire())
            .await
            .map_err(timed_out)??;
        let mut connection = SocketConnection(Some(acquired));
        let conn = connection.0.as_mut().expect("connection just acquired");
        // Keep the guard armed across both awaits, including task cancellation.
        // A lost COMMIT acknowledgement leaves cleanup to Membership::drop.
        let result = match tokio::time::timeout_at(deadline, self.prepare_release(conn))
            .await
            .map_err(timed_out)?
        {
            Ok(Some((tx, call))) => tokio::time::timeout(commit_timeout, tx.commit())
                .await
                .map_err(|_| sqlx::Error::Protocol("Social voice commit timed out".into()))?
                .map(|()| Some(call)),
            Ok(None) => Ok(None),
            Err(error) => Err(error),
        };
        drop(connection.0.take());
        let Some(call) = result? else {
            return Ok(None);
        };
        if let Some(g) = &mut self.ctx.0.voice_presence.state.lock().current {
            g.sockets.remove(&self.token);
        }
        Ok(call)
    }

    async fn prepare_release<'a>(
        &self,
        connection: &'a mut PgConnection,
    ) -> sqlx::Result<Option<(Transaction<'a, Postgres>, Option<PrivateVoiceChatRow>)>> {
        let mut tx = serialized(connection.begin().await?, &self.address).await?;
        // Wait out in-flight legacy renewals and generation renewals before
        // taking the snapshot that decides whether this wallet has peers.
        sqlx::query("SELECT token FROM social.voice_socket WHERE address=$1 AND valid_until <> 'infinity' FOR SHARE")
            .bind(&self.address).execute(&mut *tx).await?;
        sqlx::query(concat!(
            "SELECT pg_advisory_xact_lock_shared(lock_key) FROM (
                SELECT DISTINCT ",
            generation_key!("o.generation"),
            " AS lock_key
                FROM social.voice_socket_owner o JOIN social.voice_socket s ON s.token=o.token
                WHERE s.address=$1 ORDER BY lock_key
             ) owners"
        ))
        .bind(&self.address)
        .execute(&mut *tx)
        .await?;
        if !self.still_owned() {
            return Ok(None);
        }
        let owned = sqlx::query(
            "DELETE FROM social.voice_socket s USING social.voice_generation g, social.voice_socket_owner o
             WHERE s.token=$1 AND s.address=$2 AND o.token=s.token AND o.generation=$3 AND o.generation=g.id
               AND g.valid_until > timezone('UTC',clock_timestamp())",
        )
        .bind(self.token)
        .bind(&self.address)
        .bind(self.generation)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if owned != 1 {
            return Ok(None);
        }
        // Take the same row lock as acceptance, then check participants with
        // a fresh statement snapshot. Never select a successor after waiting.
        let candidate: Option<Uuid> = sqlx::query_scalar("SELECT id FROM social.private_voice_chats c
            WHERE (caller_address=$1 OR callee_address=$1) AND created_at <= timezone('UTC',now())
              AND NOT EXISTS (SELECT 1 FROM social.voice_socket s
                  LEFT JOIN social.voice_socket_owner o ON o.token=s.token
                  LEFT JOIN social.voice_generation g ON g.id=o.generation
                  WHERE s.address=$1 AND COALESCE(g.valid_until,s.valid_until)>timezone('UTC',clock_timestamp()))
              AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id)
            ORDER BY created_at DESC LIMIT 1 FOR UPDATE")
            .bind(&self.address).fetch_optional(&mut *tx).await?;
        let row = if let Some(id) = candidate {
            if !self.still_owned() {
                return Ok(None);
            }
            sqlx::query(
                "DELETE FROM social.private_voice_chats WHERE id=$1 AND NOT EXISTS
                 (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=$1)
                 AND EXISTS (SELECT 1 FROM social.voice_generation WHERE id=$2
                    AND valid_until > timezone('UTC',clock_timestamp()))
                 RETURNING id,caller_address,callee_address",
            )
            .bind(id)
            .bind(self.generation)
            .fetch_optional(&mut *tx)
            .await?
        } else {
            None
        };
        Ok(Some((tx, row.as_ref().map(voice_row))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::{db::Db, profiles::Profiles, voice::fake::FakeVoiceRooms};

    fn voice_context(pool: &PgPool) -> Context {
        Context::new(
            Default::default(),
            Db::new(pool.clone()),
            Profiles::new(None),
            Arc::new(FakeVoiceRooms::new(pool.clone())),
        )
    }

    #[test]
    fn failed_renewal_fences_the_whole_generation_at_the_local_deadline() {
        let close = Arc::new(SocketClose::default());
        let mut state = State {
            draining: false,
            current: Some(Generation {
                id: Uuid::new_v4(),
                confirmed: Instant::now() - Duration::from_secs(80),
                sockets: HashMap::from([(Uuid::new_v4(), Arc::downgrade(&close))]),
                abandoned: VecDeque::new(),
            }),
        };
        let g = state.live().unwrap();
        assert!(!close.is_ended());
        g.confirmed = Instant::now() - STOP_AFTER;
        assert!(state.live().is_none());
        assert!(close.is_ended());
    }

    #[tokio::test]
    async fn a_local_fence_skips_database_release_even_when_the_pool_is_closed() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let member = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        ctx.0.voice_presence.state.lock().fence();
        pool.close().await;
        assert!(member.release().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn cancellation_replaces_the_connection_while_completed_queries_reuse_it() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let recorder = dcl_metrics::Registry::new(&[crate::SERVICE_FAMILIES])
            .unwrap()
            .build_recorder(dcl_metrics::PrometheusBuilder::new())
            .unwrap();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let pid = async || {
            sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        let original = pid().await;
        socket_io(&pool, async |connection| {
            sqlx::query("SELECT 1").execute(connection).await?;
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(pid().await, original);
        // Cancel after acquisition, with a PostgreSQL operation pending.
        let started = tokio::sync::Notify::new();
        tokio::select! {
            biased;
            _ = started.notified() => {}
            _ = socket_io(&pool, async |connection| {
                started.notify_one();
                sqlx::query("SELECT pg_sleep(1)").execute(connection).await?;
                Ok(())
            }) => panic!("the in-flight operation should have been cancelled"),
        }
        assert_ne!(pid().await, original);
        let scrape = recorder.handle().render();
        assert!(
            scrape.contains("social_voice_connection_detaches_total 1"),
            "{scrape}"
        );
    }

    #[tokio::test]
    async fn interrupted_release_preparation_replaces_the_connection_and_queues_cleanup() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let member = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        let token = member.token;
        sqlx::raw_sql(
            "CREATE FUNCTION social.slow_prepare() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(1); RETURN OLD; END $$;
            CREATE TRIGGER slow_prepare BEFORE DELETE ON social.voice_socket
            FOR EACH ROW EXECUTE FUNCTION social.slow_prepare();",
        )
        .execute(&pool)
        .await
        .unwrap();
        let pid = async || {
            sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        let original = pid().await;
        let result = member
            .release_with_timeouts(Duration::from_millis(200), DB_TIMEOUT)
            .await;
        assert!(
            matches!(result, Err(sqlx::Error::Protocol(reason)) if reason == "Social voice release timed out")
        );
        drop(member);
        assert!(
            ctx.0
                .voice_presence
                .state
                .lock()
                .live()
                .unwrap()
                .abandoned
                .contains(&token)
        );
        assert_ne!(pid().await, original);
    }

    #[tokio::test]
    async fn an_ambiguous_commit_frees_the_pool_slot_and_queues_cleanup() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let member = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        let token = member.token;
        sqlx::raw_sql(
            "CREATE FUNCTION social.slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(0.8); RETURN OLD; END $$;
            CREATE CONSTRAINT TRIGGER slow_commit AFTER DELETE ON social.voice_socket
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION social.slow_commit();",
        )
        .execute(&pool)
        .await
        .unwrap();
        let result = member
            .release_with_timeouts(RELEASE_TIMEOUT, Duration::from_millis(50))
            .await;
        assert!(
            matches!(result, Err(sqlx::Error::Protocol(reason)) if reason == "Social voice commit timed out")
        );
        drop(member);
        assert!(
            ctx.0
                .voice_presence
                .state
                .lock()
                .live()
                .unwrap()
                .abandoned
                .contains(&token)
        );
        // The only connection was detached. A new backend can serve work.
        sqlx::query("SELECT 1").execute(&pool).await.unwrap();
    }

    #[tokio::test]
    async fn a_commit_crossing_the_preparation_deadline_still_publishes_ended_once() {
        use crate::rpc::{proto::v2::PrivateVoiceChatStatus, pubsub::SocialEvent};
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let member = ctx.enter_voice_presence("alice", &close).await.unwrap();
        let mut listener = ctx.pubsub().subscribe("bob");
        let call: Uuid = sqlx::query_scalar(
            "INSERT INTO social.private_voice_chats(id,caller_address,callee_address)
            VALUES(gen_random_uuid(),'alice','bob') RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        // Delay the delete and COMMIT separately. Each statement fits its
        // PostgreSQL budget, but the combined time exceeds two seconds.
        sqlx::raw_sql("CREATE FUNCTION social.delay_disconnect() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(TG_ARGV[0]::float8); RETURN OLD; END $$;
            CREATE TRIGGER slow_delete BEFORE DELETE ON social.private_voice_chats
              FOR EACH ROW EXECUTE FUNCTION social.delay_disconnect(0.9);
            CREATE CONSTRAINT TRIGGER slow_commit AFTER DELETE ON social.private_voice_chats
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION social.delay_disconnect(1.2);")
            .execute(&pool).await.unwrap();
        let started = Instant::now();
        ctx.leave_voice_presence(member).await;
        assert!(started.elapsed() > RELEASE_TIMEOUT);
        let event = listener.try_recv().unwrap();
        assert!(matches!(&*event, SocialEvent::PrivateVoice(update)
            if update.call_id == call.to_string() && update.status == PrivateVoiceChatStatus::VoiceChatEnded as i32));
        assert!(listener.try_recv().is_err());
    }

    #[tokio::test]
    async fn waiting_renewal_precedes_late_admission_and_cleanup_skips_busy_owners() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let member = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        let id = member.generation;
        let mut held = pool.begin().await.unwrap();
        lock_generation_shared(&mut held, id).await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *held)
            .await
            .unwrap();
        // Exercise the same exclusive lock without the production
        // wait budget while the test coordinates three connections.
        let renewal = async {
            let mut tx = pool.begin().await.unwrap();
            lock_generation_exclusive(&mut tx, id).await.unwrap();
            tx.commit().await.unwrap();
        };
        let late = async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))",
            )
            .bind(pid)
            .fetch_one(&pool)
            .await
            .unwrap()
            {
                tokio::task::yield_now().await;
            }
            let mut tx = pool.begin().await.unwrap();
            let granted: bool = sqlx::query_scalar(concat!(
                "SELECT pg_try_advisory_xact_lock_shared(",
                generation_key!("$1::uuid"),
                ")"
            ))
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            assert!(!granted, "late reader bypassed queued heartbeat");
            held.commit().await.unwrap();
        };
        tokio::time::timeout(DB_TIMEOUT, async { tokio::join!(renewal, late) })
            .await
            .unwrap();
        assert!(renew(&pool, id, &[]).await.unwrap());

        let mut reader = pool.begin().await.unwrap();
        lock_generation_shared(&mut reader, id).await.unwrap();
        sqlx::query("UPDATE social.voice_generation SET valid_until=timezone('UTC',now())-interval '1 second' WHERE id=$1")
            .bind(id).execute(&pool).await.unwrap();
        clean_expired(&pool).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_socket")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        reader.commit().await.unwrap();
        sqlx::raw_sql("CREATE FUNCTION social.check_cleanup_locks() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory') THEN
                    RAISE EXCEPTION 'cleanup held generation locks while deleting tokens';
                END IF;
                RETURN OLD;
            END $$;
            CREATE TRIGGER check_cleanup_locks BEFORE DELETE ON social.voice_socket
              FOR EACH ROW EXECUTE FUNCTION social.check_cleanup_locks();")
            .execute(&pool).await.unwrap();
        clean_expired(&pool).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_socket")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn a_disconnect_wave_drains_before_the_next_heartbeat_period() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let active = ctx
            .enter_voice_presence("active", &close)
            .await
            .unwrap()
            .unwrap();
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "WITH abandoned AS (
                INSERT INTO social.voice_socket(token,address,valid_until)
                SELECT gen_random_uuid(), 'departed', 'infinity' FROM generate_series(1,10000)
                RETURNING token
             )
             INSERT INTO social.voice_socket_owner(token,generation)
             SELECT token,$1 FROM abandoned RETURNING token",
        )
        .bind(active.generation)
        .fetch_all(&pool)
        .await
        .unwrap();

        // Poll the real loop into its normal sleep before the wave arrives.
        tokio::time::pause();
        let maintenance = ctx.maintain_voice_presence();
        tokio::pin!(maintenance);
        tokio::select! {
            biased;
            _ = &mut maintenance => panic!("heartbeat stopped"),
            _ = tokio::task::yield_now() => {}
        }
        {
            let mut state = ctx.0.voice_presence.state.lock();
            let g = state.current.as_mut().unwrap();
            g.sockets.extend(ids.iter().map(|id| (*id, Weak::new())));
        }
        for token in ids {
            drop(Membership {
                ctx: ctx.clone(),
                generation: active.generation,
                token,
                address: "departed".into(),
                commit_started: true,
            });
        }
        assert!(ctx.enter_voice_presence("new", &close).await.is_err());
        let started = Instant::now();
        let wall = std::time::Instant::now();
        // Keep virtual time fixed during database I/O. The wall deadline
        // catches a loop waiting for another period or retrying forever.
        tokio::select! {
            _ = &mut maintenance => panic!("heartbeat stopped"),
            _ = async {
                while !ctx.0.voice_presence.state.lock().current.as_ref().unwrap().abandoned.is_empty() {
                    assert!(wall.elapsed() < Duration::from_secs(15));
                    tokio::task::yield_now().await;
                }
            } => {}
        }
        assert_eq!(started.elapsed(), Duration::ZERO);
        tokio::time::resume();
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT token FROM social.voice_socket")
                .fetch_one(&pool)
                .await
                .unwrap(),
            active.token
        );
        let next = ctx
            .enter_voice_presence("new", &close)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next.generation, active.generation);
        assert!(!close.is_ended());
    }

    #[tokio::test]
    async fn renewal_caps_the_lock_budget_and_cleanup_restores_the_normal_budget() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SET LOCAL lock_timeout = 0")
            .execute(&mut *tx)
            .await
            .unwrap();
        cap_presence_waits(&mut tx, RENEWAL_LOCK_MS).await.unwrap();
        let waits: bool = sqlx::query_scalar(
            "SELECT current_setting('lock_timeout')::interval = interval '1 second'
             AND current_setting('statement_timeout')::interval <= interval '1500 ms'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(waits);
        cap_presence_waits(&mut tx, PRESENCE_LOCK_MS).await.unwrap();
        let restored: bool = sqlx::query_scalar(
            "SELECT current_setting('lock_timeout')::interval = interval '500 ms'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(restored);
    }

    #[tokio::test]
    async fn renewal_and_release_preserve_stricter_operator_timeouts() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let mut tx = pool.begin().await.unwrap();
        sqlx::query(
            "SELECT set_config('lock_timeout','200ms',true),
            set_config('statement_timeout','800ms',true),
            set_config('idle_in_transaction_session_timeout','900ms',true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        cap_presence_waits(&mut tx, RENEWAL_LOCK_MS).await.unwrap();
        cap_presence_waits(&mut tx, PRESENCE_LOCK_MS).await.unwrap();
        let preserved: bool = sqlx::query_scalar(
            "SELECT current_setting('lock_timeout')::interval=interval '200ms'
            AND current_setting('statement_timeout')::interval=interval '800ms'
            AND current_setting('idle_in_transaction_session_timeout')::interval=interval '900ms'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(preserved);
    }

    #[tokio::test]
    async fn release_deadline_includes_waiting_for_a_pool_connection() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let departing = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        let token = departing.token;
        let held = pool.acquire().await.unwrap();
        let result = tokio::time::timeout(DB_TIMEOUT, departing.release())
            .await
            .expect("pool starvation must not bypass the release deadline");
        assert!(
            matches!(result, Err(sqlx::Error::Protocol(message)) if message == "Social voice release timed out")
        );
        drop(departing);
        drop(held);
        let state = ctx.0.voice_presence.state.lock();
        let g = state.current.as_ref().unwrap();
        assert!(g.sockets.is_empty());
        assert_eq!(g.abandoned, [token]);
    }

    #[tokio::test]
    async fn a_blocked_call_release_cannot_hold_an_unrelated_wallet_heartbeat() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let ctx = voice_context(&pool);
        let close = Arc::new(SocketClose::default());
        let peer_close = Arc::new(SocketClose::default());
        let departing = ctx
            .enter_voice_presence("alice", &close)
            .await
            .unwrap()
            .unwrap();
        let peer = ctx
            .enter_voice_presence("carol", &peer_close)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(peer.generation, departing.generation);
        let token = departing.token;
        let call: Uuid = sqlx::query_scalar(
            "INSERT INTO social.private_voice_chats(id,caller_address,callee_address)
            VALUES(gen_random_uuid(),'alice','bob') RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let mut blocker = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "SELECT pg_backend_pid() FROM social.private_voice_chats WHERE id=$1 FOR UPDATE",
        )
        .bind(call)
        .fetch_one(&mut *blocker)
        .await
        .unwrap();

        // Start renewal while release holds the shared generation lock and
        // waits for the call. Keep the call locked through both operations.
        let heartbeat = async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))",
            )
            .bind(pid)
            .fetch_one(&pool)
            .await
            .unwrap()
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            renew(&pool, peer.generation, &[]).await.unwrap()
        };
        let (release, renewed) = tokio::time::timeout(DB_TIMEOUT, async {
            tokio::join!(departing.release(), heartbeat)
        })
        .await
        .expect("the heartbeat must complete while the call stays locked");
        let Err(sqlx::Error::Database(error)) = release else {
            panic!("expected a server lock timeout")
        };
        assert_eq!(error.code().as_deref(), Some("55P03"));
        assert!(renewed);
        drop(departing);
        let pending: Vec<_> = ctx
            .0
            .voice_presence
            .state
            .lock()
            .current
            .as_ref()
            .unwrap()
            .abandoned
            .iter()
            .copied()
            .collect();
        assert_eq!(pending, [token]);
        assert!(renew(&pool, peer.generation, &pending).await.unwrap());
        assert!(!peer_close.is_ended());
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT token FROM social.voice_socket")
                .fetch_one(&pool)
                .await
                .unwrap(),
            peer.token
        );
        blocker.rollback().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM social.private_voice_chats")
                .fetch_one(&pool)
                .await
                .unwrap(),
            call
        );
    }

    #[tokio::test]
    async fn only_the_last_registered_socket_can_end_a_pending_call() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let context = || voice_context(&pool);
        let (a, b) = (context(), context());
        let close = Arc::new(SocketClose::default());
        let open = |who: Context| {
            let close = close.clone();
            async move {
                who.enter_voice_presence("Alice", &close)
                    .await
                    .unwrap()
                    .unwrap()
            }
        };
        let crashed = context();
        let stale_close = Arc::new(SocketClose::default());
        let stale = crashed
            .enter_voice_presence("Alice", &stale_close)
            .await
            .unwrap()
            .unwrap();
        sqlx::query("UPDATE social.voice_generation SET valid_until=timezone('UTC',now()) - interval '1 second' WHERE id=$1").bind(stale.generation).execute(&pool).await.unwrap();
        assert!(stale.release().await.unwrap().is_none());
        assert!(!renew(&pool, stale.generation, &[]).await.unwrap());
        let rejected = Arc::new(SocketClose::default());
        assert!(
            crashed
                .enter_voice_presence("Alice", &rejected)
                .await
                .is_err()
        );
        assert!(stale_close.is_ended());
        let restarted = open(crashed.clone()).await;
        assert_ne!(stale.generation, restarted.generation);
        assert!(restarted.release().await.unwrap().is_none());
        // A generation without live sockets sleeps. If its row disappeared,
        // the failed admission must allow immediate startup on the next try.
        sqlx::query("DELETE FROM social.voice_generation WHERE id=$1")
            .bind(restarted.generation)
            .execute(&pool)
            .await
            .unwrap();
        let retry = Arc::new(SocketClose::default());
        assert!(crashed.enter_voice_presence("Alice", &retry).await.is_err());
        let recovered = open(crashed).await;
        assert_ne!(recovered.generation, restarted.generation);
        assert!(recovered.release().await.unwrap().is_none());
        // A failed or cancelled pre-commit attempt leaves no work. A
        // full backlog blocks admission without losing any queued token.
        {
            let pressure = context();
            let mut pending = open(pressure.clone()).await;
            let token = pending.token;
            sqlx::query("DELETE FROM social.voice_socket WHERE token=$1")
                .bind(token)
                .execute(&pool)
                .await
                .unwrap();
            pending.commit_started = false;
            drop(pending);
            {
                let mut state = pressure.0.voice_presence.state.lock();
                let g = state.current.as_mut().unwrap();
                assert!(g.abandoned.is_empty());
                g.abandoned.resize(CLEANUP_BATCH, token);
            }
            assert!(
                pressure
                    .enter_voice_presence("Alice", &close)
                    .await
                    .is_err()
            );
            assert_eq!(
                pressure
                    .0
                    .voice_presence
                    .state
                    .lock()
                    .current
                    .as_ref()
                    .unwrap()
                    .abandoned
                    .len(),
                CLEANUP_BATCH
            );
        }
        let first = open(a.clone()).await;
        let second = open(a.clone()).await;
        assert_eq!(first.generation, second.generation);
        let abandoned = second.token;
        drop(second);
        let ids =
            a.0.voice_presence
                .state
                .lock()
                .current
                .as_ref()
                .unwrap()
                .abandoned
                .clone();
        assert_eq!(ids, vec![abandoned]);
        assert!(
            renew(&pool, first.generation, ids.as_slices().0)
                .await
                .unwrap()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM social.voice_socket_owner WHERE generation=$1"
            )
            .bind(first.generation)
            .fetch_one(&pool)
            .await
            .unwrap(),
            1
        );
        let other = open(b.clone()).await;
        assert_ne!(first.generation, other.generation);
        a.end_sockets(1001, "shutdown", Duration::ZERO).await;
        assert!(a.enter_voice_presence("alice", &close).await.is_err());
        let insert = || {
            sqlx::query_scalar::<_,Uuid>("INSERT INTO social.private_voice_chats(id,caller_address,callee_address) VALUES(gen_random_uuid(),'alice','bob') RETURNING id").fetch_one(&pool)
        };
        let id = insert().await.unwrap();
        assert!(first.release().await.unwrap().is_none());
        assert_eq!(other.release().await.unwrap().unwrap().id, id);
        b.clean_expired_sockets().await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM social.voice_socket")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        b.clean_expired_sockets().await;
        assert!(
            !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM social.voice_generation WHERE id=$1)"
            )
            .bind(stale.generation)
            .fetch_one(&pool)
            .await
            .unwrap()
        );
        let racing = insert().await.unwrap();
        let (left, right) = tokio::join!(open(context()), open(context()));
        let (one, two) = tokio::join!(left.release(), right.release());
        let ended: Vec<_> = [one.unwrap(), two.unwrap()]
            .into_iter()
            .flatten()
            .map(|r| r.id)
            .collect();
        assert_eq!(ended, vec![racing]);
        let new_id = insert().await.unwrap();
        let mixed = open(b.clone()).await;
        sqlx::query("INSERT INTO social.voice_socket(token,address,valid_until) VALUES(gen_random_uuid(),'alice',timezone('UTC',now()) + interval '2 minutes')")
            .execute(&pool).await.unwrap();
        assert!(mixed.release().await.unwrap().is_none());
        sqlx::query("DELETE FROM social.voice_socket WHERE valid_until <> 'infinity'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(first.release().await.unwrap().is_none());
        let later = open(b.clone()).await;
        sqlx::query("UPDATE social.private_voice_chats SET created_at=timezone('UTC',now())+interval '1 hour' WHERE id=$1").bind(new_id).execute(&pool).await.unwrap();
        assert!(later.release().await.unwrap().is_none());
        sqlx::query(
            "UPDATE social.private_voice_chats SET created_at=timezone('UTC',now()) WHERE id=$1",
        )
        .bind(new_id)
        .execute(&pool)
        .await
        .unwrap();
        let last = open(b).await;
        sqlx::query("INSERT INTO social.private_voice_chat_participants(call_id,address,status) VALUES($1,'bob','connected')").bind(new_id).execute(&pool).await.unwrap();
        assert!(last.release().await.unwrap().is_none());
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM social.private_voice_chats")
                .fetch_one(&pool)
                .await
                .unwrap(),
            new_id
        );
    }
}
