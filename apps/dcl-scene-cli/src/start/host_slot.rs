//! The preview's hold on the first project's authoritative-server isolate.
//!
//! scene.json's `authoritativeMultiplayer` can flip under a running preview
//! (the /scene page's switch, a hand edit), so the isolate lives in a slot on
//! [`AppState`] that follows the flag, not in a local of `start`.
//!
//! The server is the Explorer's headless engine when this preview has it and
//! a LiveKit server: the engine joins the LiveKit scene room as
//! `authoritative-server`, where clients are. Otherwise it is the node
//! harness, which joins the built-in ws-room and has no LiveKit transport, so
//! while the scene has that server the preview keeps comms there: clients on
//! a LiveKit scene room would never meet it.

use super::AppState;
use crate::live_reload::ReloadEvent;
use crate::ux;
use std::path::Path;
use std::sync::PoisonError;

/// Said once at startup, in place of spawning the embedded livekit-server.
pub(super) fn note_voice_off() {
    ux::note(
        "voice off for this preview: the authoritative host joins the built-in ws-room, \
         so comms stay there (--no-host brings voice back, without the server)",
    );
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

    /// The LiveKit server clients are sent to. None while the scene has a
    /// server under node, whatever `livekit` holds: the headless engine is in
    /// the LiveKit scene room, the node harness is not.
    /// Returns once the built-in livekit-server, started beside the preview
    /// rather than before it, has answered or been given up on: at once in
    /// every other case. What names the comms transport waits here, so a
    /// client asking in the server's first moments is never told ws-room
    /// and then LiveKit.
    pub(super) async fn voice_settled(&self) {
        let mut starting = self.voice_starting.clone();
        let _ = starting.wait_for(|starting| !*starting).await;
    }

    pub(super) fn voice(&self) -> Option<&crate::livekit::Livekit> {
        self.livekit
            .get()
            .filter(|_| self.server_engine.is_some() || !self.hosts_scene())
    }

    /// The path the engine of this preview asks for its scene room under.
    pub(super) fn server_room_secret(&self) -> Option<&str> {
        self.server_engine
            .as_ref()
            .map(|_| self.server_secret.as_str())
    }

    /// The router's clones of the state outlive `start`; the isolate must not.
    pub(super) fn release_host(&self) {
        *self.host.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }

    /// Whether the isolate is attached and still alive, not merely spawned.
    pub(super) fn host_running(&self) -> bool {
        let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
        slot.as_mut()
            .is_some_and(|isolate| matches!(isolate.child.try_wait(), Ok(None)))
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
        if was_running && (!wanted || (stale && !follows_reloads)) {
            *slot = None;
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
        let spawned = match &self.server_engine {
            Some(bin) => crate::host::spawn_engine(
                bin,
                &first.root,
                &preview,
                &format!("{preview}/server-room/{}", self.server_secret),
                &{
                    let (x, y) = crate::joinblock::base_coords(&first.scene_json);
                    format!("{x},{y}")
                },
            ),
            None => crate::host::spawn_isolate(&first.root, &preview, "room-1"),
        };
        match spawned {
            Ok(isolate) => {
                let engine = isolate.is_engine();
                *slot = Some(isolate);
                ux::note_arrow(if engine {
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
