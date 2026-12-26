//! The supervisor's exit codes, which the controller reads from the container's last
//! termination. The supervisor's exit closes the engine's stdin, and the engine then exits too.
//!
//! | Code | When | Then |
//! |---|---|---|
//! | 0 | `409 superseded`, after `remove-scene` | the scene is done |
//! | 1 | a setup error, or the engine bridge or the health listener stopping | the kubelet restarts the supervisor |
//! | 75 | `scene-broken` | the kubelet restarts the supervisor |
//! | 78 | a fatal refusal from the mint endpoint, or `scene-failed` | the controller stamps `multiplayer.decentraland.org/failed-at` and keeps the pod for the failure cooldown, then deletes it and replaces it while the room has players |
//! | 143 | SIGTERM, SIGINT or `409 terminating` after `add-scene` | the supervisor waits for scene removal if added, then exits |
//!
//! The kubelet restarts the supervisor after a 78. Once the controller stamps the pod,
//! an initial mint gets `409 terminating` and the supervisor exits 78 again under back-off.
//! If a restart added the scene before the stamp landed, the same refusal during renewal
//! starts a bounded shutdown and exits 143. The stamp still governs failure recovery.

/// `409 superseded`, after `remove-scene`. The only clean completion.
pub const SUPERSEDED: i32 = 0;
/// A setup error (bad configuration or annotations), or the engine bridge or the health
/// listener stopping.
pub const SETUP: i32 = 1;
/// `scene-broken`: the scene failed at runtime; a restart may recover it.
pub const SCENE_BROKEN: i32 = 75;
/// The engine reported `scene-failed` or minting failed fatally. Fatal refusals include
/// `400`, a second `401`, `403 not-assigned` or `403 image-not-pinned`, `409 terminating`
/// before `add-scene`, and `409 stale-engine` after retries. A response that breaks the
/// contract or names another scene is also fatal.
pub const FATAL: i32 = 78;
/// SIGTERM, SIGINT or a mint refused with `409 terminating` after `add-scene`.
pub const TERMINATED: i32 = 143;
