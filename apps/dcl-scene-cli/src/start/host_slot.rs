//! The preview's hold on the first project's authoritative-server isolate.
//!
//! scene.json's `authoritativeMultiplayer` can flip under a running preview
//! (the /scene page's switch, a hand edit), so the isolate lives in a slot on
//! [`AppState`] that follows the flag, not in a local of `start`.
//!
//! The server is the Explorer's headless engine, the one that runs a deployed
//! scene's server: it joins the LiveKit scene room as `authoritative-server`,
//! where clients are. Nothing stands in for it, and a scene that declares a
//! server is not previewed without one: without the engine (none for this
//! machine, or one that does not start here) or without a LiveKit server
//! (`--no-livekit`, `--tunnel`, one that did not start) `start` refuses, at
//! startup or, for what is only found out later, by stopping the preview
//! with the same error ([`NoServer`]). `--no-host` is the one way to run
//! such a scene without its server.
//!
//! Nothing but this preview starts the engine again, so [`AppState::watch_host`]
//! looks at it: an engine that stops is said, and started again a few times.

use super::AppState;
use crate::live_reload::ReloadEvent;
use crate::ux::{self, TrySteps, UserError};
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

/// Why this preview cannot run the server its scene declares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NoServer {
    /// No LiveKit server for the engine to join, and what left it out.
    NoLivekit(&'static str),
    /// The built-in livekit-server was started and did not come up.
    LivekitDown,
    /// The binary embeds no engine for this machine.
    NoEngine,
    /// The embedded engine does not start on this machine.
    EngineBroken,
    /// The engine ran and said it cannot serve here.
    EngineRefused,
    /// The engine's process could not be started.
    Spawn(String),
}

impl NoServer {
    pub(super) fn why(&self) -> String {
        match self {
            NoServer::NoLivekit(left_out) => format!(
                "the headless engine joins LiveKit scene rooms only, and this preview has no \
                 LiveKit server ({left_out})"
            ),
            NoServer::LivekitDown => "the headless engine joins LiveKit scene rooms only, and the \
             built-in livekit-server did not start"
                .to_string(),
            NoServer::NoEngine => {
                "this build carries no headless engine for this machine".to_string()
            }
            NoServer::EngineBroken => {
                "the built-in headless engine does not start on this machine".to_string()
            }
            NoServer::EngineRefused => {
                "the headless engine said it cannot run on this machine; its lines above say why"
                    .to_string()
            }
            NoServer::Spawn(e) => format!("the headless engine could not be started: {e}"),
        }
    }

    /// The error `start` ends with, at startup or under a running preview.
    pub(crate) fn error(&self) -> UserError {
        let fix = match self {
            NoServer::NoLivekit(_) | NoServer::LivekitDown => {
                "pass --livekit-url (with --livekit-api-key and --livekit-api-secret) to name a \
                 LiveKit server the engine and the clients can reach"
                    .to_string()
            }
            _ => format!(
                "set {} to a `headless` executable that runs here, with `dcl_deno_ipc` beside it",
                crate::host::ENGINE_BIN_ENV
            ),
        };
        UserError::new(
            "the scene declares a server (scene.json authoritativeMultiplayer) and this preview \
             cannot run it",
            TrySteps::one(fix)
                .and("pass --no-host to preview the scene without its server, on purpose"),
        )
        .why(self.why())
    }
}

/// Ends a server that is no longer wanted without holding up a runtime
/// thread for the engine's grace.
fn retire(isolate: crate::host::Isolate) {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => {
            runtime.spawn_blocking(move || drop(isolate));
        }
        Err(_) => drop(isolate),
    }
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

    /// The engine is not used again by this preview.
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

    /// The LiveKit server clients are sent to, with or without a server for
    /// the scene: the headless engine is in the LiveKit scene room too.
    pub(super) fn voice(&self) -> Option<&crate::livekit::Livekit> {
        self.livekit.get()
    }

    /// Why this preview could not run a server for its first scene, if it
    /// could not: asked before the scene's flag is switched on, and when it
    /// is found on. Nothing is said while the built-in livekit-server is
    /// still starting. Looks for the embedded engine, so it can block.
    pub(super) fn cannot_host(&self) -> Option<NoServer> {
        if self.no_host || *self.voice_starting.borrow() {
            return None;
        }
        if self.livekit.get().is_none() {
            return Some(match self.no_livekit {
                Some(left_out) => NoServer::NoLivekit(left_out),
                None => NoServer::LivekitDown,
            });
        }
        if self.engine_refused() {
            return Some(NoServer::EngineRefused);
        }
        if self.engine().is_none() {
            return Some(if crate::server_engine_embed::present() {
                NoServer::EngineBroken
            } else {
                NoServer::NoEngine
            });
        }
        None
    }

    /// Stops the preview: its scene declares a server that cannot run here.
    /// The first reason is the one `start` ends with.
    pub(super) fn refuse(&self, why: NoServer) {
        self.stop.send_if_modified(|stop| {
            if stop.is_some() {
                return false;
            }
            *stop = Some(why);
            true
        });
    }

    /// Returns once the preview was refused under way, with why.
    pub(super) async fn refused(&self) -> NoServer {
        let mut stop = self.stop.subscribe();
        loop {
            if let Some(why) = stop.borrow_and_update().clone() {
                return why;
            }
            if stop.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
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
    /// livekit-server came up: the engine has no room to join without it.
    pub(super) async fn attach_host(self: Arc<Self>) {
        self.voice_settled().await;
        self.follow_host(None);
    }

    /// Looks at the engine while the preview runs. One that stopped (another
    /// preview serves the scene, the scene broke it, it crashed) is taken out
    /// of the slot, so the preview stops saying it runs, and is started again
    /// up to [`RESTARTS`] times in a row, each after a longer wait. After
    /// that the next build of the scene tries once more.
    pub(super) async fn watch_host(self: Arc<Self>) {
        let mut failures = 0_u32;
        let mut retry_at = None;
        loop {
            tokio::time::sleep(WATCH_EVERY).await;
            let stopped = {
                let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
                if slot.as_mut().is_some_and(|isolate| !isolate.alive()) {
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
                        "\u{25c9} multiplayer: the headless engine cannot run this preview's server ({how}) \
                         and is not started again"
                    ));
                    self.refuse(NoServer::EngineRefused);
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

    /// Bring the server in line with the flag: attach it when the flag is
    /// on, drop it when it is off. A build leaves a running engine where it
    /// is: it reloads the scene on the preview's reload message, as an
    /// explorer does.
    pub(super) fn follow_host(&self, rebuilt: Option<&Path>) {
        let Some(first) = self.first_project() else {
            return;
        };
        let wanted = self.hosts_scene();
        let mut slot = self.host.lock().unwrap_or_else(PoisonError::into_inner);
        let was_running = slot.is_some();
        if !wanted && let Some(old) = slot.take() {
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
        // Whether there is a LiveKit server is not known yet: `attach_host`
        // follows once it is, and a slow one must not read as none.
        if *self.voice_starting.borrow() {
            return;
        }
        if let Some(why) = self.cannot_host() {
            self.refuse(why);
            return;
        }
        // the engine has a room to join only where there is a LiveKit server
        let Some((bin, lk)) = self.engine().zip(self.livekit.get()) else {
            return;
        };
        let spawned = crate::host::spawn_engine(
            bin,
            &first.root,
            &format!("http://127.0.0.1:{}", self.port),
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
        );
        match spawned {
            Ok(isolate) => {
                *slot = Some(isolate);
                ux::note_arrow(if rebuilt.is_some() {
                    "authoritative server attached: the headless engine, in the LiveKit scene room. \
                     A Bevy explorer already in the preview meets it once opened again from the \
                     preview's page, whose links now name this preview's gatekeeper"
                } else {
                    "authoritative server attached: the headless engine, in the LiveKit scene room \
                     (scene.json authoritativeMultiplayer; --no-host or --no-server to skip)"
                });
            }
            Err(e) => self.refuse(NoServer::Spawn(format!("{e:#}"))),
        }
    }
}
