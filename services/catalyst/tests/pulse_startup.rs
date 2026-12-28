//! `catalyst pulse` waits for its database and its deployment lease, and for nothing else.
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use catalyst::comms::interfaces::PulseGeneration;
use catalyst::pulse_generation::HeldPulseGeneration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, ChildStdout, Command};
use tokio::time::timeout;

use crate::gate;
use crate::held_port::HeldPort;

const WAITING: &str = "Pulse is waiting to start";
const LISTENING: &str = "listening (enet)";

struct Pulse {
    child: Child,
    log: Lines<BufReader<ChildStdout>>,
    metrics: HeldPort,
    dir: PathBuf,
}

impl Drop for Pulse {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn audience() -> String {
    format!("pulse-startup-test-{}", uuid::Uuid::new_v4())
}

impl Pulse {
    async fn start(database: &str, audience: &str, bind: &str) -> Self {
        Self::start_with(database, audience, bind, &[]).await
    }

    async fn start_with(database: &str, audience: &str, bind: &str, more: &[(&str, &str)]) -> Self {
        let dir = std::env::temp_dir().join(audience);
        std::fs::create_dir_all(&dir).unwrap();
        let metrics = HeldPort::new().await;
        let mut child = Command::new(env!("CARGO_BIN_EXE_catalyst"))
            .arg("pulse")
            .env_clear()
            .env("DATABASE_URL", database)
            .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", audience)
            .env("JOB_LEASE_KEEPALIVE_MS", "3000")
            .env("COMMS_MODERATOR_TOKEN", "pulse-test")
            .env("PULSE_BANS_URL", "http://127.0.0.1:1/bans")
            .env("PULSE_BIND", bind)
            .env(
                "PULSE_METRICS_BIND",
                format!("127.0.0.1:{}", metrics.number),
            )
            .env("PULSE_REPLAY_STATE_PATH", dir.join("replay.tsv"))
            .env("RUST_LOG", "info")
            .env("NO_COLOR", "1")
            .envs(more.iter().copied())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let log = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            log,
            metrics,
            dir,
        }
    }

    /// The next log line containing `text`.
    async fn logs(&mut self, text: &str) -> String {
        let line = timeout(Duration::from_secs(60), async {
            while let Some(line) = self.log.next_line().await.unwrap() {
                if line.contains(text) {
                    return Some(line);
                }
            }
            None
        })
        .await
        .unwrap_or_else(|_| panic!("Pulse did not log {text:?} in time"));
        match line {
            Some(line) => line,
            None => {
                let (status, error) = self.exits().await;
                panic!("Pulse ended with {status} before it logged {text:?}: {error}")
            }
        }
    }

    async fn exits(&mut self) -> (ExitStatus, String) {
        let mut error = String::new();
        let mut stderr = self.child.stderr.take().unwrap();
        timeout(Duration::from_secs(60), async {
            stderr.read_to_string(&mut error).await.unwrap();
            (self.child.wait().await.unwrap(), error)
        })
        .await
        .expect("Pulse did not exit in time")
    }

    /// What its readiness probe asks.
    async fn answers_metrics(&self) -> bool {
        TcpStream::connect(("127.0.0.1", self.metrics.number))
            .await
            .is_ok()
    }
}

/// The test database at `port` of this host, for as long as the task runs.
async fn database_at(port: u16, database: &reqwest::Url) -> tokio::task::JoinHandle<()> {
    let upstream = (
        database.host_str().unwrap().to_owned(),
        database.port().unwrap_or(5432),
    );
    let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut server = TcpStream::connect(&upstream).await.unwrap();
            connections.spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
            });
        }
    })
}

async fn database_url() -> Option<reqwest::Url> {
    gate::required_database_in_ci();
    let url = catalyst::db::scratch::url().await?;
    Some(url.parse().unwrap())
}

#[tokio::test]
async fn pulse_waits_for_a_database_that_is_down_and_exits_when_it_loses_the_lease() {
    let Some(database) = database_url().await else {
        return;
    };
    let port = HeldPort::new().await;
    let mut away = database.clone();
    away.set_host(Some("127.0.0.1")).unwrap();
    away.set_port(Some(port.number)).unwrap();
    let mut pulse = Pulse::start(away.as_str(), &audience(), "127.0.0.1:0").await;
    pulse.logs(WAITING).await;
    assert!(!pulse.answers_metrics().await, "not ready without a lease");

    let back = database_at(port.number, &database).await;
    pulse.logs(LISTENING).await;
    assert!(pulse.answers_metrics().await);

    back.abort();
    let (status, error) = pulse.exits().await;
    assert!(!status.success());
    assert!(error.contains("generation was revoked"), "{error}");
}

#[tokio::test]
async fn a_second_pulse_waits_for_the_lease_and_starts_under_a_later_generation() {
    let Some(database) = database_url().await else {
        return;
    };
    let pool = catalyst::db::scratch::pool(4).await.unwrap();
    let audience = audience();
    let first = HeldPulseGeneration::acquire(pool.clone(), audience.clone())
        .await
        .unwrap();
    let epoch = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT epoch FROM social.pulse_authority_generation WHERE deployment_audience=$1",
        )
        .bind(&audience)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let held = epoch().await;

    let mut stopped = Pulse::start(database.as_str(), &audience, "127.0.0.1:0").await;
    let reason = stopped.logs(WAITING).await;
    assert!(reason.contains("another Pulse generation"), "{reason}");
    let pid = stopped.child.id().unwrap().to_string();
    let signalled = Command::new("kill").args(["-TERM", &pid]).status().await;
    assert!(signalled.unwrap().success());
    let (status, error) = stopped.exits().await;
    assert!(status.success(), "a stop ends the wait: {status} {error}");

    let port = HeldPort::new().await;
    let mut through = database.clone();
    through.set_host(Some("127.0.0.1")).unwrap();
    through.set_port(Some(port.number)).unwrap();
    let route = database_at(port.number, &database).await;
    let mut second = Pulse::start(through.as_str(), &audience, "127.0.0.1:0").await;
    second.logs(WAITING).await;
    // The wait outlives the session it asked on.
    route.abort();
    let reason = second.logs(WAITING).await;
    assert!(
        reason.contains("cannot take the deployment lease"),
        "{reason}"
    );
    let _route = database_at(port.number, &database).await;
    assert!(!second.answers_metrics().await, "not ready without a lease");
    assert_eq!(epoch().await, held);
    assert!(!first.lost().is_cancelled());

    first.close().await;
    second.logs(LISTENING).await;
    assert!(epoch().await > held);
}

#[tokio::test]
async fn pulse_reads_its_certificate_again_after_the_wait() {
    let Some(database) = database_url().await else {
        return;
    };
    let port = HeldPort::new().await;
    let mut away = database.clone();
    away.set_host(Some("127.0.0.1")).unwrap();
    away.set_port(Some(port.number)).unwrap();
    let audience = audience();
    let (cert, key) = (
        std::env::temp_dir().join(format!("{audience}.crt")),
        std::env::temp_dir().join(format!("{audience}.key")),
    );
    let signed = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    std::fs::write(&cert, signed.cert.pem()).unwrap();
    std::fs::write(&key, signed.signing_key.serialize_pem()).unwrap();
    let mut pulse = Pulse::start_with(
        away.as_str(),
        &audience,
        "127.0.0.1:0",
        &[
            ("PULSE_WT_ENABLED", "true"),
            ("PULSE_WT_BIND", "127.0.0.1:0"),
            ("PULSE_WT_CERT_PATH", cert.to_str().unwrap()),
            ("PULSE_WT_KEY_PATH", key.to_str().unwrap()),
        ],
    )
    .await;
    pulse.logs(WAITING).await;
    std::fs::remove_file(&cert).unwrap();
    let _back = database_at(port.number, &database).await;
    let (status, error) = pulse.exits().await;
    std::fs::remove_file(&key).unwrap();
    assert!(!status.success());
    assert!(error.contains("reading PULSE_WT_CERT_PATH"), "{error}");
}

/// A PostgreSQL that accepts TLS with a certificate no client trusts.
async fn untrusted_database() -> u16 {
    let signed = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    let key =
        rustls::pki_types::PrivateKeyDer::try_from(signed.signing_key.serialize_der()).unwrap();
    let provider = rustls::crypto::ring::default_provider().into();
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![signed.cert.der().clone()], key)
        .unwrap();
    let tls = tokio_rustls::TlsAcceptor::from(std::sync::Arc::new(config));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut request = [0; 8];
            client.read_exact(&mut request).await.unwrap();
            client.write_all(b"S").await.unwrap();
            let _ = tls.accept(client).await;
        }
    });
    port
}

#[tokio::test]
async fn pulse_exits_at_once_on_a_setting_that_waiting_cannot_fix() {
    let mut untrusted = Pulse::start(
        &format!(
            "postgres://postgres@localhost:{}/postgres?sslmode=verify-full",
            untrusted_database().await
        ),
        &audience(),
        "127.0.0.1:0",
    )
    .await;
    let (status, error) = untrusted.exits().await;
    assert!(!status.success());
    assert!(error.contains("certificate"), "{error}");

    let Some(mut database) = database_url().await else {
        return;
    };
    let port = HeldPort::new().await;
    let away = format!("postgres://postgres@127.0.0.1:{}/postgres", port.number);
    let mut wrong_bind = Pulse::start(&away, &audience(), "not an address").await;
    let (status, error) = wrong_bind.exits().await;
    assert!(!status.success());
    assert!(error.contains("invalid socket address"), "{error}");

    let signed =
        ["one", "two"].map(|name| rcgen::generate_simple_self_signed(vec![name.into()]).unwrap());
    for (cert, reason) in [
        ("old".to_owned(), "no certificates found in PEM"),
        (signed[1].cert.pem(), "certificate error"),
    ] {
        let mut wrong_certificate = Pulse::start_with(
            &away,
            &audience(),
            "127.0.0.1:0",
            &[
                ("PULSE_WT_ENABLED", "true"),
                ("PULSE_WT_BIND", "127.0.0.1:0"),
                ("PULSE_WT_CERT_PEM", &cert),
                ("PULSE_WT_KEY_PEM", &signed[0].signing_key.serialize_pem()),
            ],
        )
        .await;
        let (status, error) = wrong_certificate.exits().await;
        assert!(!status.success());
        assert!(error.contains(reason), "{error}");
    }

    database.set_path("/no-such-database");
    let mut wrong_database = Pulse::start(database.as_str(), &audience(), "127.0.0.1:0").await;
    let (status, error) = wrong_database.exits().await;
    assert!(!status.success());
    assert!(error.contains("no-such-database"), "{error}");
    while let Some(line) = wrong_database.log.next_line().await.unwrap() {
        assert!(!line.contains(WAITING), "{line}");
    }
}
