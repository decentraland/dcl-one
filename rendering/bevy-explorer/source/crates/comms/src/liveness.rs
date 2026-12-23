//! When the server of a WebSocket counts as gone: its machine or the network can vanish without
//! closing the socket.

use std::{
    future::Future,
    pin::pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

use anyhow::bail;
use bevy::platform::time::Instant;
use common::sync::MutexExt;
use tokio::sync::mpsc::Receiver;

use crate::{
    room_connection::{AdmissionError, FailureKind},
    NetworkMessage,
};

#[cfg(test)]
pub(crate) mod test_server;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
pub(crate) struct Liveness {
    /// For the upgrade and each step after it. The connector gives this client 10 s to ask for its
    /// challenge and 60 s to sign it.
    pub handshake: Duration,
    pub ping_interval: Duration,
    /// For any frame after a ping. It runs from the ping, not from the last frame: a suspended page
    /// sends none, and its socket may still work.
    pub answer: Duration,
}

pub(crate) const LIVENESS: Liveness = Liveness {
    handshake: Duration::from_secs(60),
    ping_interval: Duration::from_secs(15),
    answer: Duration::from_secs(25),
};

/// A wait that ends this late was slept through, by the page or the computer.
const SLEPT: Duration = Duration::from_secs(1);

/// `next`, given up on after `limit`.
pub(crate) async fn heard_within<T>(
    limit: Duration,
    next: impl Future<Output = T>,
) -> Result<T, AdmissionError> {
    platform::http::within(limit, next)
        .await
        .ok_or(AdmissionError::new(FailureKind::Transient))
}

/// What the server says in one step of the handshake. The step has one limit, whatever pings come
/// meanwhile.
pub(crate) async fn handshake_step(
    liveness: &Liveness,
    stream: &mut platform::WebSocket,
) -> Result<Vec<u8>, anyhow::Error> {
    let response = heard_within(liveness.handshake, async {
        loop {
            match stream.next().await {
                Some(Ok(ping)) if ping.is_ping() => {}
                response => break response,
            }
        }
    });
    let Some(response) = response.await? else {
        bail!("stream closed unexpectedly awaiting challenge")
    };
    Ok(response?.into_data())
}

/// What the two halves of an admitted socket know of its server.
pub(crate) struct Watch {
    liveness: Liveness,
    /// When the first ping went out that no frame has followed.
    unanswered: Mutex<Option<Instant>>,
    /// Unset until an answer comes: a server may send none, and is then never given up.
    answers: AtomicBool,
}

pub(crate) enum Outgoing {
    Ping,
    Message(NetworkMessage),
}

impl Watch {
    pub fn new(liveness: Liveness) -> Self {
        Self {
            liveness,
            unanswered: Mutex::default(),
            answers: AtomicBool::default(),
        }
    }

    /// What to send next, or `None` once `receiver` is closed. `next_ping` is when a ping is due.
    pub async fn outgoing(
        &self,
        next_ping: &mut Instant,
        receiver: &mut Receiver<NetworkMessage>,
    ) -> Option<Outgoing> {
        let left = next_ping.saturating_duration_since(Instant::now());
        if !left.is_zero() {
            if let Some(next) = platform::http::within(left, receiver.recv()).await {
                return next.map(Outgoing::Message);
            }
        }
        self.unanswered
            .lock_ignore_poison()
            .get_or_insert_with(Instant::now);
        *next_ping = Instant::now() + self.liveness.ping_interval;
        Some(Outgoing::Ping)
    }

    /// Waits for `send`. No ping goes out meanwhile, so from `next_ping` on the server has to be
    /// heard as if one had.
    pub async fn sending<T>(&self, next_ping: Instant, send: impl Future<Output = T>) -> T {
        let started = Instant::now();
        let mut wait = next_ping.saturating_duration_since(started);
        let mut send = pin!(send);
        loop {
            if let Some(sent) = platform::http::within(wait, send.as_mut()).await {
                if started.elapsed() > self.liveness.ping_interval {
                    // The server took it. A ping is due, and its answer gets the whole time.
                    *self.unanswered.lock_ignore_poison() = None;
                }
                return sent;
            }
            self.unanswered
                .lock_ignore_poison()
                .get_or_insert_with(Instant::now);
            wait = self.liveness.ping_interval;
        }
    }

    /// The server answers what is sent with each ping. A pong says so by itself.
    pub fn answered(&self) {
        self.answers.store(true, Ordering::Relaxed);
    }

    /// The next message, or `None` once the socket is closed. Fails when a server that answers
    /// pings has stopped.
    pub async fn incoming(
        &self,
        read: &mut platform::WebSocketSplitStream,
    ) -> Result<Option<Vec<u8>>, anyhow::Error> {
        loop {
            let waited = self
                .unanswered
                .lock_ignore_poison()
                .map(|ping| ping.elapsed());
            let left = match waited {
                Some(waited) if self.answers.load(Ordering::Relaxed) => {
                    self.liveness.answer.saturating_sub(waited)
                }
                _ => self.liveness.ping_interval,
            };
            let since = Instant::now();
            let Some(next) = platform::http::within(left, read.next()).await else {
                if since.elapsed() > left + SLEPT {
                    // An answer sent meanwhile may still be on its way.
                    if let Some(ping) = self.unanswered.lock_ignore_poison().as_mut() {
                        *ping = Instant::now();
                    }
                } else if left.is_zero() {
                    return Err(AdmissionError::new(FailureKind::Transient).into());
                }
                continue;
            };
            let Some(next) = next else {
                return Ok(None);
            };
            let next = next?;
            *self.unanswered.lock_ignore_poison() = None;
            if next.is_pong() {
                self.answered();
            } else if !next.is_ping() {
                // a ping has been answered by the socket itself
                return Ok(Some(next.into_data()));
            }
        }
    }
}
