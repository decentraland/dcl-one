//! What an error report is made of, on every target: which log lines are breadcrumbs, the tags and
//! the consent rule. No log line is an event: a platform module sends only a crash.

use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Mutex, MutexGuard,
};

use bevy::log::{
    tracing::{Event as LogEvent, Subscriber},
    tracing_subscriber::{layer::Context, Layer},
    Level,
};
use common::{log_fields::Fields, scrub, sync::MutexExt};

use super::{platform, Player, SceneTags, Settings};

pub(super) const MAX_CHARS: usize = 2000;
// `log_panics` logs a panic under this target, and the panic report already covers it.
pub(super) const PANIC_TARGET: &str = "panic";

pub(super) static ENABLED: AtomicBool = AtomicBool::new(false);
pub(super) static CONSENT: AtomicBool = AtomicBool::new(false);
pub(super) static FACTS: Mutex<Facts> = Mutex::new(Facts::new());
// Panics reported this session, for the debug panel.
pub(super) static PANICS: AtomicU32 = AtomicU32::new(0);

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

/// What the tags of a report are made of.
pub(super) struct Facts {
    pub session_id: String,
    pub catalyst_url: String,
    pub content_url: String,
    pub lambda_url: String,
    pub wallet: String,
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

/// Error, warn and info lines are breadcrumbs, except the line a panic logs.
fn is_breadcrumb(level: Level, target: &str) -> bool {
    target != PANIC_TARGET && level <= Level::INFO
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

/// The log layer that keeps the engine's error, warn and info lines as breadcrumbs.
pub struct ReportLayer;

pub fn layer() -> ReportLayer {
    ReportLayer
}

impl<S: Subscriber> Layer<S> for ReportLayer {
    fn on_event(&self, event: &LogEvent<'_>, _: Context<'_, S>) {
        let metadata = event.metadata();
        let level = *metadata.level();
        if !ENABLED.load(Ordering::Relaxed) || level > Level::INFO {
            return;
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        // an event from the `log` crate carries its own target
        let target = fields.log_target().unwrap_or(metadata.target());
        if is_breadcrumb(level, target) {
            let message = clip(&scrub::credentials(&fields.message()), MAX_CHARS);
            platform::breadcrumb(level, target, message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_warn_and_info_lines_are_breadcrumbs_and_finer_ones_are_not() {
        for level in [Level::ERROR, Level::WARN, Level::INFO] {
            assert!(is_breadcrumb(level, "ipfs"));
        }
        for level in [Level::DEBUG, Level::TRACE] {
            assert!(!is_breadcrumb(level, "ipfs"));
        }
    }

    #[test]
    fn a_panic_is_left_to_the_panic_report() {
        assert!(!is_breadcrumb(Level::ERROR, PANIC_TARGET));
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
