//! What an error report is made of, on every target: which log lines are events, which are
//! breadcrumbs, the tags, and the repeat and consent rules. A platform module sends them.

use std::{
    cell::Cell,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Mutex, MutexGuard,
    },
};

use bevy::log::{
    tracing::{Event as LogEvent, Subscriber},
    tracing_subscriber::{layer::Context, Layer},
    Level,
};
use common::{log_fields::Fields, scrub, sync::MutexExt};
use console::log_ring::{SCENE_ECHO_TARGET, SCENE_ERROR_TARGET};

use super::{platform, Player, SceneTags, Settings};

pub(super) const MAX_CHARS: usize = 2000;
// Error events a session sends, whatever their text.
pub(super) const MAX_EVENTS: usize = 100;
// `log_panics` logs a panic under this target, and the panic report already covers it.
const PANIC_TARGET: &str = "panic";
// Crates that run scene code: what they log is the scene's fault unless it panics.
const SCENE_RUNTIMES: [&str; 6] = [
    "dcl_deno",
    "dcl_js",
    "dcl_wasm",
    "dcl_scene_wasm",
    "dcl_wasmtime",
    "dcl_types::interface",
];
const DISK_FULL: [&str; 3] = [
    "no space left on device",
    "not enough space on the disk",
    "disk full",
];
const NETWORK: [&str; 6] = [
    "error sending request",
    "dns error",
    "connection refused",
    "connection reset",
    "timed out",
    "network is unreachable",
];

pub(super) static ENABLED: AtomicBool = AtomicBool::new(false);
pub(super) static CONSENT: AtomicBool = AtomicBool::new(false);
pub(super) static FACTS: Mutex<Facts> = Mutex::new(Facts::new());
static DEBOUNCE: Mutex<Debounce> = Mutex::new(Debounce::new());
// Events reported this session, for the debug panel.
pub(super) static EVENTS: AtomicU32 = AtomicU32::new(0);

thread_local! {
    // A line logged while a report is being made is not reported.
    static BUSY: Cell<bool> = const { Cell::new(false) };
}

/// The lock; on the web only tried a few times, because the page's thread may not wait.
pub(super) fn lock<T>(mutex: &Mutex<T>) -> Option<MutexGuard<'_, T>> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        Some(mutex.lock_ignore_poison())
    }
    #[cfg(target_arch = "wasm32")]
    {
        (0..1000).find_map(|_| {
            let guard = mutex.try_lock_ignore_poison();
            if guard.is_none() {
                std::hint::spin_loop();
            }
            guard
        })
    }
}

/// What the tags of an event are made of.
pub(super) struct Facts {
    pub session_id: String,
    pub catalyst_url: String,
    pub content_url: String,
    pub lambda_url: String,
    pub wallet: String,
    pub local_scene: bool,
    pub scene: Option<SceneTags>,
}

impl Facts {
    pub(super) const fn new() -> Self {
        Self {
            session_id: String::new(),
            catalyst_url: String::new(),
            content_url: String::new(),
            lambda_url: String::new(),
            wallet: String::new(),
            local_scene: false,
            scene: None,
        }
    }

    /// The tags every report carries, those with a value.
    pub(super) fn tags(&self) -> Vec<(&'static str, &str)> {
        let scene = self.scene.as_ref();
        [
            ("session_id", Some(self.session_id.as_str())),
            ("wallet", Some(self.wallet.as_str())),
            ("base_catalyst_url", Some(self.catalyst_url.as_str())),
            ("base_content_url", Some(self.content_url.as_str())),
            ("base_lambda_url", Some(self.lambda_url.as_str())),
            (
                "current_scene.base_parcel",
                scene.map(|s| s.base_parcel.as_str()),
            ),
            ("current_scene.name", scene.map(|s| s.name.as_str())),
            (
                "current_scene.sdk_version",
                scene.map(|s| s.sdk_version.as_str()),
            ),
        ]
        .into_iter()
        .filter_map(|(name, value)| value.filter(|v| !v.is_empty()).map(|v| (name, v)))
        .collect()
    }
}

/// The errors already reported, so a repeat is dropped.
pub(super) struct Debounce {
    pub(super) seen: Vec<u64>,
}

impl Debounce {
    pub(super) const fn new() -> Self {
        Self { seen: Vec::new() }
    }

    pub(super) fn admit(&mut self, key: u64) -> bool {
        if self.seen.len() >= MAX_EVENTS || self.seen.contains(&key) {
            return false;
        }
        self.seen.push(key);
        true
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Event,
    Breadcrumb,
    Skip,
}

fn route(level: Level, target: &str) -> Route {
    let scene = target == SCENE_ECHO_TARGET
        || target == SCENE_ERROR_TARGET
        || SCENE_RUNTIMES.iter().any(|runtime| within(target, runtime));
    if target == PANIC_TARGET || level > Level::INFO {
        Route::Skip
    } else if level == Level::ERROR && !scene {
        Route::Event
    } else {
        Route::Breadcrumb
    }
}

fn within(target: &str, module: &str) -> bool {
    target
        .strip_prefix(module)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with("::"))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Decision {
    Event,
    Breadcrumb,
    Drop,
}

pub(super) fn decide(
    level: Level,
    target: &str,
    message: &str,
    consent: bool,
    local_scene: bool,
    debounce: &mut Debounce,
) -> Decision {
    match route(level, target) {
        Route::Skip => Decision::Drop,
        Route::Breadcrumb => Decision::Breadcrumb,
        Route::Event => {
            // kept as context for the next event; a repeat would only crowd the others out
            if !consent || is_noise(message, local_scene) {
                Decision::Breadcrumb
            } else if debounce.admit(key(target, message)) {
                Decision::Event
            } else {
                Decision::Drop
            }
        }
    }
}

fn is_noise(message: &str, local_scene: bool) -> bool {
    let message = message.to_ascii_lowercase();
    let any = |patterns: &[&str]| patterns.iter().any(|pattern| message.contains(pattern));
    any(&DISK_FULL) || (local_scene && any(&NETWORK))
}

fn key(target: &str, message: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    target.hash(&mut hasher);
    message.hash(&mut hasher);
    hasher.finish()
}

pub(super) fn category(target: &str) -> &str {
    target.split("::").next().unwrap_or(target)
}

pub(super) fn clip(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

/// Takes what a run knows when it starts.
pub(super) fn load(settings: &Settings) {
    *FACTS.lock_ignore_poison() = Facts {
        session_id: settings.session_id.clone(),
        catalyst_url: settings.catalyst_url.clone(),
        content_url: settings.content_url.clone(),
        lambda_url: settings.lambda_url.clone(),
        ..Facts::new()
    };
    CONSENT.store(settings.consent, Ordering::Relaxed);
}

// The setters run in engine systems, which may wait.
pub fn set_consent(consent: bool) {
    if CONSENT.swap(consent, Ordering::Relaxed) != consent {
        platform::consent_changed(consent);
    }
}

pub fn set_player(player: Player) {
    {
        let mut facts = FACTS.lock_ignore_poison();
        facts.session_id = player.session_id;
        facts.wallet = player.wallet;
        facts.local_scene = player.local_scene;
    }
    platform::tags_changed();
}

pub fn set_scene(scene: Option<SceneTags>) {
    FACTS.lock_ignore_poison().scene = scene.map(|scene| SceneTags {
        name: clip(&scene.name, 100),
        ..scene
    });
    platform::tags_changed();
}

/// The log layer that makes events and breadcrumbs of what the engine logs.
pub struct ReportLayer;

pub fn layer() -> ReportLayer {
    ReportLayer
}

impl<S: Subscriber> Layer<S> for ReportLayer {
    fn on_event(&self, event: &LogEvent<'_>, _: Context<'_, S>) {
        let metadata = event.metadata();
        let level = *metadata.level();
        if !ENABLED.load(Ordering::Relaxed) || level > Level::INFO || BUSY.get() {
            return;
        }
        BUSY.set(true);
        let _reset = Reset;
        let mut fields = Fields::default();
        event.record(&mut fields);
        // an event from the `log` crate carries its own target
        let target = fields.log_target().unwrap_or(metadata.target());
        let message = clip(&scrub::credentials(&fields.message()), MAX_CHARS);
        report(level, target, message);
    }
}

struct Reset;

impl Drop for Reset {
    fn drop(&mut self) {
        BUSY.set(false);
    }
}

fn report(level: Level, target: &str, message: String) {
    let Some(local_scene) = lock(&FACTS).map(|facts| facts.local_scene) else {
        return;
    };
    let consent = CONSENT.load(Ordering::Relaxed);
    let Some(mut debounce) = lock(&DEBOUNCE) else {
        return;
    };
    let decision = decide(level, target, &message, consent, local_scene, &mut debounce);
    drop(debounce);
    match decision {
        Decision::Event => {
            EVENTS.fetch_add(1, Ordering::Relaxed);
            platform::event(target, message);
        }
        Decision::Breadcrumb => platform::breadcrumb(level, target, message),
        Decision::Drop => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decided(level: Level, target: &str, message: &str, consent: bool) -> Decision {
        decide(level, target, message, consent, false, &mut Debounce::new())
    }

    #[test]
    fn errors_are_events_and_warnings_and_info_are_breadcrumbs() {
        assert_eq!(decided(Level::ERROR, "ipfs", "boom", true), Decision::Event);
        assert_eq!(
            decided(Level::WARN, "ipfs", "boom", true),
            Decision::Breadcrumb
        );
        assert_eq!(
            decided(Level::INFO, "ipfs", "boom", true),
            Decision::Breadcrumb
        );
        assert_eq!(decided(Level::DEBUG, "ipfs", "boom", true), Decision::Drop);
        assert_eq!(decided(Level::TRACE, "ipfs", "boom", true), Decision::Drop);
    }

    #[test]
    fn scene_lines_are_breadcrumbs_at_every_level() {
        for target in [SCENE_ECHO_TARGET, SCENE_ERROR_TARGET] {
            for level in [Level::ERROR, Level::WARN, Level::INFO] {
                assert_eq!(decided(level, target, "boom", true), Decision::Breadcrumb);
            }
        }
    }

    #[test]
    fn what_a_scene_runtime_logs_is_a_breadcrumb_and_a_crate_named_alike_is_not() {
        for target in [
            "dcl_wasmtime::wasm_guest",
            "dcl_deno::js",
            "dcl_js::engine",
            "dcl_wasm::inner::local_storage",
            "dcl_scene_wasm",
            "dcl_types::interface",
        ] {
            assert_eq!(
                decided(Level::ERROR, target, "boom", true),
                Decision::Breadcrumb
            );
        }
        for target in ["dcl_deno_ipc", "dcl_wasm_other", "dcl_types::other", "dcl"] {
            assert_eq!(decided(Level::ERROR, target, "boom", true), Decision::Event);
        }
    }

    #[test]
    fn a_panic_is_left_to_the_panic_report() {
        assert_eq!(
            decided(Level::ERROR, PANIC_TARGET, "panicked", true),
            Decision::Drop
        );
    }

    #[test]
    fn an_error_before_the_terms_are_accepted_is_a_breadcrumb_and_not_remembered() {
        let mut debounce = Debounce::new();
        let mut decide_it =
            |consent| decide(Level::ERROR, "ipfs", "boom", consent, false, &mut debounce);
        assert_eq!(decide_it(false), Decision::Breadcrumb);
        assert_eq!(decide_it(true), Decision::Event);
    }

    #[test]
    fn breadcrumbs_are_kept_before_the_terms_are_accepted() {
        assert_eq!(
            decided(Level::WARN, "ipfs", "boom", false),
            Decision::Breadcrumb
        );
    }

    #[test]
    fn a_repeated_error_is_dropped_within_the_session() {
        let mut debounce = Debounce::new();
        let mut decide_it =
            |target, message| decide(Level::ERROR, target, message, true, false, &mut debounce);
        assert_eq!(decide_it("ipfs", "boom"), Decision::Event);
        assert_eq!(decide_it("ipfs", "boom"), Decision::Drop);
        assert_eq!(decide_it("ipfs", "other"), Decision::Event);
        assert_eq!(decide_it("comms", "boom"), Decision::Event);
    }

    #[test]
    fn the_debounce_is_bounded() {
        let mut debounce = Debounce::new();
        for i in 0..MAX_EVENTS as u64 {
            assert!(debounce.admit(i));
        }
        assert!(!debounce.admit(u64::MAX));
        assert_eq!(debounce.seen.len(), MAX_EVENTS);
    }

    #[test]
    fn a_full_disk_is_never_reported_and_a_network_failure_only_outside_a_local_scene() {
        let full = "failed to write: No space left on device (os error 28)";
        let network = "error sending request for url (https://example.test/): Connection refused";
        let mut debounce = Debounce::new();
        let mut decide_it =
            |message, local| decide(Level::ERROR, "ipfs", message, true, local, &mut debounce);
        assert_eq!(decide_it(full, false), Decision::Breadcrumb);
        assert_eq!(decide_it(network, true), Decision::Breadcrumb);
        assert_eq!(decide_it(network, false), Decision::Event);
    }

    #[test]
    fn the_category_is_the_crate_of_the_target() {
        assert_eq!(category("scene_runner::initialize_scene"), "scene_runner");
        assert_eq!(category("ipfs"), "ipfs");
    }

    #[test]
    fn the_tags_are_the_agreed_ones_and_only_those_with_a_value() {
        let mut facts = Facts::new();
        facts.session_id = "s".into();
        facts.wallet = "0xabc".into();
        assert_eq!(facts.tags(), [("session_id", "s"), ("wallet", "0xabc")]);

        facts.catalyst_url = "https://peer.example.test".into();
        facts.content_url = "https://peer.example.test/content".into();
        facts.lambda_url = "https://peer.example.test/lambdas".into();
        facts.scene = Some(SceneTags {
            base_parcel: "10,-4".into(),
            name: "Plaza".into(),
            sdk_version: "7".into(),
        });
        let names: Vec<_> = facts.tags().into_iter().map(|(name, _)| name).collect();
        assert_eq!(
            names,
            [
                "session_id",
                "wallet",
                "base_catalyst_url",
                "base_content_url",
                "base_lambda_url",
                "current_scene.base_parcel",
                "current_scene.name",
                "current_scene.sdk_version",
            ]
        );
    }
}
