// from: catalyrst/crates/catalyrst-testgate/src/nats.rs
//! A test-owned loopback broker (`nats-server` at `*_NATS_SERVER_BIN`), isolated by an
//! OS-selected port and reaped on drop.
#![allow(dead_code, reason = "each test binary uses a subset of these helpers")]

use std::{
    io::{BufRead, BufReader},
    net::SocketAddr,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread::JoinHandle,
    time::Duration,
};

/// Select the broker before allocating a scratch database. Keep the returned
/// owner alive for the test. An externally supplied broker is never stopped.
pub fn isolated() -> Option<(Option<Broker>, String)> {
    let setting = |key| {
        std::env::var(key)
            .ok()
            .filter(|value| !value.trim().is_empty())
    };
    if let Some(binary) = setting("PULSE_NATS_SERVER_BIN") {
        let broker = Broker::start(&binary, None);
        let url = broker.url();
        return Some((Some(broker), url));
    }
    if let Some(url) = setting("PULSE_NATS_TEST_URL") {
        return Some((None, url));
    }
    let reason = "provide PULSE_NATS_SERVER_BIN or an isolated PULSE_NATS_TEST_URL";
    assert_ne!(
        std::env::var("GITHUB_ACTIONS").as_deref(),
        Ok("true"),
        "{reason}"
    );
    eprintln!("SKIP: {reason}");
    None
}

pub struct Broker {
    child: Child,
    reader: Option<JoinHandle<()>>,
    pub port: u16,
}

impl Broker {
    pub fn start(binary: &str, port: Option<u16>) -> Self {
        let mut child = Command::new(binary)
            .args([
                "--addr",
                "127.0.0.1",
                "--port",
                &port.map(|p| p.to_string()).unwrap_or("-1".into()),
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start test-owned NATS broker");
        let stderr = child.stderr.take().unwrap();
        let (send, receive) = mpsc::sync_channel(1);
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                if let Some((_, address)) = line.split_once("Listening for client connections on ")
                    && let Ok(address) = address.trim().parse::<SocketAddr>()
                {
                    let _ = send.try_send(address.port());
                }
            }
        });
        let mut broker = Self {
            child,
            reader: Some(reader),
            port: 0,
        };
        broker.port = receive
            .recv_timeout(Duration::from_secs(5))
            .expect("broker did not announce its loopback port");
        broker
    }

    pub fn url(&self) -> String {
        format!("nats://127.0.0.1:{}", self.port)
    }

    #[cfg(unix)]
    pub fn signal(&mut self, signal: &str) {
        assert!(
            matches!(signal, "-STOP" | "-CONT"),
            "only fixture pause/resume is supported"
        );
        assert!(
            self.child.try_wait().unwrap().is_none(),
            "test broker already exited"
        );
        assert!(
            Command::new("kill")
                .args([signal, &self.child.id().to_string()])
                .status()
                .unwrap()
                .success()
        );
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
