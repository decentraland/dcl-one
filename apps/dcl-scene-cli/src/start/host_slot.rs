//! The preview's hold on the first project's authoritative-server isolate.
//!
//! scene.json's `authoritativeMultiplayer` can flip under a running preview
//! (the /scene page's switch, a hand edit), so the isolate lives in a slot on
//! [`AppState`] that follows the flag, not in a local of `start`.
//!
//! The server is the Explorer's headless engine when this preview has it and
//! its LiveKit server is up: the engine joins the LiveKit scene room as
//! `authoritative-server`, where clients are. Otherwise (no engine for this
//! machine, no LiveKit server, or one that did not start) it is the node
//! harness, which joins the built-in ws-room and has no LiveKit transport, so
//! while the scene has that server the preview keeps comms there: clients on
//! a LiveKit scene room would never meet it.
//!
//! Nothing but this preview starts the engine again, so [`AppState::watch_host`]
//! looks at it: an engine that stops is said, and started again a few times.

use super::AppState;
use crate::live_reload::ReloadEvent;
use crate::ux;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

/// How often the engine is looked at.
const WATCH_EVERY: Duration = Duration::from_secs(1);
/// How many times in a row a stopped engine is started again before the
/// preview leaves it to the next build.
const RESTARTS: u32 = 3;
/// An engine that ran this long had started well: its end is a new failure,
/// not one more of the same.
const STEADY: Duration = Duration::from_secs(60);

/// Said once at startup, in place of spawning the embedded livekit-server.
pub(super) fn note_voice_off() {
    ux::note(
        "voice off for this preview: without the headless engine the scene's server runs under \
         node and joins the built-in ws-room, so comms stay there (--no-host brings voice back, \
         without the server)",
    );
}

/// Ends a server that is no longer wanted without holding up a runtime
/// thread for the engine's grace.
fn retire(isolate: crate::host::Isolate) {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) if isolate.is_engine() => {
            runtime.spawn_blocking(move || drop(isolate));
        }
        _ => drop(isolate),
    }
}

/// Said once at startup, when the engine is named and no LiveKit server is.
pub(super) fn note_engine_needs_livekit() {
    ux::note(format!(
        "the scene's server runs under node, not the headless engine of {}: the engine joins \
         LiveKit scene rooms only and this preview has no LiveKit server",
        crate::host::ENGINE_BIN_ENV
    ));
}

impl AppState {
    /// Whether the first project runs with a server: its scene.json flag as
    /// it reads now, unless `--no-host` took the server away.
    pub(super) fn hosts_scene(&self) -> bool {
        !self.no_host
            && self
                .first_project()
                .is_some_and(|p| crate::entrypoint::authoritative_multiplayer(&p))
    }

    /// The headless engine this preview runs the scene's server with, as far
    /// as it is known without looking for it: none without a LiveKit server
    /// that is up, since the engine joins LiveKit scene rooms only.
    fn engine_known(&self) -> Option<&Path> {
        self.livekit.get()?;
        if self.engine_refused() {
            return None;
        }
        self.server_engine.get()?.as_deref()
    }

    fn engine_refused(&self) -> bool {
        self.engine_refused.load(Ordering::Relaxed)
    }

    /// The engine is not used again by this preview: the server is the node
    /// harness, and comms go where it is.
    pub(super) fn give_up_engine(&self) {
        self.engine_refused.store(true, Ordering::Relaxed);
    }

    /// [`AppState::engine_known`], looking for the embedded engine the first
    /// time a scene needs a server. That unpacks and runs it, on the calling
    /// thread: once per preview, and only for a scene whose flag came on
    /// after the preview started.
    fn engine(&self) -> Option<&Path> {
        self.livekit.get()?;
        if self.engine_refused() {
            return None;
        }
        self.server_engine
            .get_or_init(crate::host::embedded_engine)
            .as_deref()
    }

    /// Whether the scene has a server and it is the engine, in the LiveKit
    /// scene room: what the Bevy links name this preview's gatekeeper for.
    pub(super) fn serves_engine_room(&self) -> bool {
        self.hosts_scene() && self.engine_known().is_some()
    }

    /// Returns once the built-in livekit-server, started beside the preview
    /// rather than before it, has answered or been given up on: at once in
    /// every other case. What names the comms transport waits here, so a
    /// client asking in the server's first moments is never told ws-room
    /// and then LiveKit.
    pub(super) async fn voice_settled(&self) {
        let mut starting = self.voice_starting.clone();
        let _ = starting.wait_for(|starting| !*starting).await;
    }

    /// The LiveKit server clients are sent to. None while the scene has a
    /// server under node, whatever `livekit` holds: the headless engine is in
    /// the LiveKit scene room, the node harness is not. An engine not looked
    /// for yet counts as there; if it then does not start here, comms move.
    pub(super) fn voice(&self) -> Option<&crate::livekit::Livekit> {
        self.livekit.get().filter(|_| {
            !self.hosts_scene()
                || (!self.engine_refused() && self.server_engine.get().is_none_or(Option::is_some))
        })
    }

    /// The router's clones of the state outlive `start`; the isolate must
    /// not. The engine is waited for here, on the way out: its group must not
    /// outlive the preview.
    pub(super) fn release_host(&self) {
        let ended = self
            .host
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        drop(ended);
    }

    /// Whether the isolate is attached and still alive, not merely spawned.
    pub(super) fn host_running(&self) -> bool {
        let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
        slot.as_mut().is_some_and(crate::host::Isolate::alive)
    }

    /// The first attach, once it is known whether the built-in
    /// livekit-server came up: with it the server is the engine, without it
    /// the node harness on the ws-room, where clients then are.
    pub(super) async fn attach_host(self: Arc<Self>) {
        self.voice_settled().await;
        if self.hosts_scene()
            && self.livekit.get().is_none()
            && self.server_engine.get().is_some_and(Option::is_some)
        {
            ux::note(
                "the scene's server runs under node, on the built-in ws-room: the headless engine \
                 joins LiveKit scene rooms only and this preview's LiveKit server did not start",
            );
        }
        self.follow_host(None);
    }

    /// Looks at the engine while the preview runs. One that stopped (another
    /// preview serves the scene, the scene broke it, it crashed) is taken out
    /// of the slot, so the preview stops saying it runs, and is started again
    /// up to [`RESTARTS`] times in a row, each after a longer wait. After
    /// that the next build of the scene tries once more. The node harness is
    /// not watched here: it is replaced on every build.
    pub(super) async fn watch_host(self: Arc<Self>) {
        let mut failures = 0_u32;
        let mut retry_at = None;
        loop {
            tokio::time::sleep(WATCH_EVERY).await;
            let stopped = {
                let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
                if slot
                    .as_mut()
                    .is_some_and(|isolate| isolate.is_engine() && !isolate.alive())
                {
                    slot.take()
                } else {
                    None
                }
            };
            if let Some(mut engine) = stopped {
                if engine.age() >= STEADY {
                    failures = 0;
                }
                failures += 1;
                // it has ended, so this waits for nothing
                let status = engine.end();
                let how = status.map_or_else(|| "ended".to_string(), |status| status.to_string());
                if status.and_then(|status| status.code()) == Some(crate::host::ENGINE_UNAVAILABLE)
                {
                    retry_at = None;
                    self.give_up_engine();
                    ux::note_clocked(format!(
                        "\u{25c9} multiplayer: the headless engine cannot run this preview's server ({how}); \
                         its lines above say why. The server runs under node from here, on the built-in \
                         ws-room: comms move there and clients already in the preview rejoin to meet it"
                    ));
                    self.follow_host(None);
                } else if failures > RESTARTS {
                    retry_at = None;
                    ux::note_clocked(format!(
                        "\u{25c9} multiplayer: the server stopped ({how}) {failures} times in a row and is not \
                         started again; its lines above say why. The next build of the scene tries once more, \
                         and --no-host runs the preview without a server"
                    ));
                } else {
                    let wait = Duration::from_secs(1 << failures);
                    retry_at = Some(tokio::time::Instant::now() + wait);
                    ux::note_clocked(format!(
                        "\u{25c9} multiplayer: the server stopped ({how}); starting it again in {}s",
                        wait.as_secs()
                    ));
                }
            }
            if retry_at.is_some_and(|at| tokio::time::Instant::now() >= at) {
                retry_at = None;
                self.follow_host(None);
            }
        }
    }

    /// A rebuild is when the flag's flip lands and when the server's bundle
    /// goes stale; a model save is neither.
    pub(super) fn follow_reload(&self, root: &Path, event: &ReloadEvent) {
        if matches!(event, ReloadEvent::Scene) {
            self.follow_host(Some(root));
        }
    }

    /// Bring the server isolate in line with the flag: attach it when the flag
    /// is on, drop it when it is off, and after `rebuilt` was built swap a
    /// running node isolate for a fresh one, since it runs the bundle it
    /// loaded. The headless engine stays: it reloads the scene on the
    /// preview's reload message, as an explorer does.
    pub(super) fn follow_host(&self, rebuilt: Option<&Path>) {
        let Some(first) = self.first_project() else {
            return;
        };
        let wanted = self.hosts_scene();
        let stale = rebuilt.is_some_and(|root| root == first.root);
        let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
        let was_running = slot.is_some();
        let follows_reloads = slot.as_ref().is_some_and(crate::host::Isolate::is_engine);
        if was_running
            && (!wanted || (stale && !follows_reloads))
            && let Some(old) = slot.take()
        {
            retire(old);
        }
        if !wanted {
            if was_running {
                ux::note_clocked(
                    "\u{25c9} multiplayer: host detached (scene.json authoritativeMultiplayer is off)",
                );
            }
            return;
        }
        if slot.is_some() {
            return;
        }
        let preview = format!("http://127.0.0.1:{}", self.port);
        // the engine is used only where there is a LiveKit server to join
        let spawned = match self.engine().zip(self.livekit.get()) {
            Some((bin, lk)) => crate::host::spawn_engine(
                bin,
                &first.root,
                &preview,
                // The token that names the engine `authoritative-server`,
                // the identity explorers take the scene's authoritative
                // traffic from: minted here, for the scene this preview
                // serves, and served to nobody.
                &lk.local_adapter(
                    crate::host::ENGINE_IDENTITY,
                    &lk.scene_room(&super::http::scene_id_for(&first, &self.machine)),
                ),
                &{
                    let (x, y) = crate::joinblock::base_coords(&first.scene_json);
                    format!("{x},{y}")
                },
                lk.on_this_machine(),
            ),
            None => crate::host::spawn_isolate(&first.root, &preview, "room-1"),
        };
        match spawned {
            Ok(isolate) => {
                let engine = isolate.is_engine();
                *slot = Some(isolate);
                ux::note_arrow(if engine && rebuilt.is_some() {
                    "authoritative server attached: the headless engine, in the LiveKit scene room. \
                     A Bevy explorer already in the preview meets it once opened again from the \
                     preview's page, whose links now name this preview's gatekeeper"
                } else if engine {
                    "authoritative server attached: the headless engine, in the LiveKit scene room \
                     (scene.json authoritativeMultiplayer; --no-host or --no-server to skip)"
                } else if was_running {
                    "authoritative host restarted on the new build"
                } else {
                    "authoritative host attached (scene.json authoritativeMultiplayer; --no-host or --no-server to skip)"
                });
                if self.livekit.get().is_some() && !was_running && !engine {
                    ux::note(
                        "comms moved to the built-in ws-room while the scene has a server, which has no \
                         LiveKit transport; clients already in the preview rejoin to meet it",
                    );
                }
            }
            Err(e) => ux::report_watch(&e),
        }
    }
}
