//! Sentry reports for the desktop build: error lines are events, warnings and info breadcrumbs.
//! Nothing leaves before the terms are accepted, and scene-code lines are never events.

use std::{
    cell::Cell,
    collections::VecDeque,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use bevy::log::{
    tracing::{Event as LogEvent, Subscriber},
    tracing_subscriber::{layer::Context, Layer},
    Level,
};
use common::{log_fields::Fields, scrub, sync::MutexExt};
use console::log_ring::{SCENE_ECHO_TARGET, SCENE_ERROR_TARGET};
use sentry::{
    protocol::{Event, Level as Severity},
    transports::DefaultTransportFactory,
    types::{Dsn, ParseDsnError},
    Breadcrumb, Client, ClientOptions, Envelope, SessionMode, Transport, TransportFactory,
    TransportOptions,
};

use super::{Player, SceneTags, Settings};

// One build-time value, like the Segment write key; unset, nothing here runs.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");
// As many as Sentry's own default.
const MAX_BREADCRUMBS: usize = 100;
const MAX_CHARS: usize = 2000;
// Error events a session sends, whatever their text.
const MAX_EVENTS: usize = 100;
// `log_panics` logs a panic under this target, and the panic hook already reports it.
const PANIC_TARGET: &str = "panic";
// Crates that run scene code: what they log is the scene's fault unless it panics.
const SCENE_RUNTIMES: [&str; 4] = ["dcl_deno", "dcl_js", "dcl_wasmtime", "dcl_types::interface"];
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

static ENABLED: AtomicBool = AtomicBool::new(false);
static CONSENT: AtomicBool = AtomicBool::new(false);
static FACTS: Mutex<Facts> = Mutex::new(Facts::new());
static BREADCRUMBS: Mutex<VecDeque<Breadcrumb>> = Mutex::new(VecDeque::new());
static DEBOUNCE: Mutex<Debounce> = Mutex::new(Debounce::new());

thread_local! {
    // A line logged while a report is being made is not reported.
    static BUSY: Cell<bool> = const { Cell::new(false) };
}

/// What the tags of an event are made of.
struct Facts {
    session_id: String,
    catalyst_url: String,
    content_url: String,
    lambda_url: String,
    wallet: String,
    local_scene: bool,
    scene: Option<SceneTags>,
}

impl Facts {
    const fn new() -> Self {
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
    fn tags(&self) -> Vec<(&'static str, &str)> {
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
struct Debounce {
    seen: Vec<u64>,
}

impl Debounce {
    const fn new() -> Self {
        Self { seen: Vec::new() }
    }

    fn admit(&mut self, key: u64) -> bool {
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
enum Decision {
    Event,
    Breadcrumb,
    Drop,
}

fn decide(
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

fn category(target: &str) -> &str {
    target.split("::").next().unwrap_or(target)
}

fn clip(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

fn severity(level: Level) -> Severity {
    if level == Level::ERROR {
        Severity::Error
    } else if level == Level::WARN {
        Severity::Warning
    } else {
        Severity::Info
    }
}

fn push_breadcrumb(crumbs: &mut VecDeque<Breadcrumb>, crumb: Breadcrumb) {
    if crumbs.len() == MAX_BREADCRUMBS {
        crumbs.pop_front();
    }
    crumbs.push_back(crumb);
}

fn dsn_of(raw: Option<&str>) -> Result<Option<Dsn>, ParseDsnError> {
    raw.filter(|raw| !raw.is_empty())
        .map(str::parse::<Dsn>)
        .transpose()
}

pub struct Guard {
    client: Arc<Client>,
}

impl Guard {
    /// Ends the session and sends what is queued, within 2 s; call it when the app exits.
    pub fn finish(self) {
        ENABLED.store(false, Ordering::Relaxed);
        sentry::end_session();
        self.client.close(None);
    }
}

/// Starts reporting when the build has a DSN, else does nothing.
pub fn init(settings: Settings) -> Option<Guard> {
    let dsn = match dsn_of(DSN) {
        Ok(dsn) => dsn?,
        Err(_) => {
            eprintln!("BEVY_SENTRY_DSN is not a valid DSN: error reports are off");
            return None;
        }
    };
    *FACTS.lock_ignore_poison() = Facts {
        session_id: settings.session_id,
        catalyst_url: settings.catalyst_url,
        content_url: settings.content_url,
        lambda_url: settings.lambda_url,
        ..Facts::new()
    };
    CONSENT.store(settings.consent, Ordering::Relaxed);
    let mut options = ClientOptions::new()
        .release(settings.release)
        .environment(settings.environment)
        .auto_session_tracking(true)
        .session_mode(SessionMode::Application)
        .shutdown_timeout(Duration::from_secs(2))
        .max_breadcrumbs(0)
        .before_send(before_send)
        .transport(GatedTransport);
    options.dsn = Some(dsn);
    // the client is closed by `Guard::finish`, not by the init guard's drop
    std::mem::forget(sentry::init(options));
    let client = sentry::Hub::main().client()?;
    ENABLED.store(client.is_enabled(), Ordering::Relaxed);
    Some(Guard { client })
}

pub fn set_consent(consent: bool) {
    CONSENT.store(consent, Ordering::Relaxed);
}

pub fn set_player(player: Player) {
    let mut facts = FACTS.lock_ignore_poison();
    facts.wallet = player.wallet;
    facts.local_scene = player.local_scene;
}

pub fn set_scene(scene: Option<SceneTags>) {
    FACTS.lock_ignore_poison().scene = scene.map(|scene| SceneTags {
        name: clip(&scene.name, 100),
        ..scene
    });
}

/// Adds the tags and breadcrumbs, and drops the event until the terms are accepted.
fn before_send(mut event: Event<'static>) -> Option<Event<'static>> {
    if !CONSENT.load(Ordering::Relaxed) {
        return None;
    }
    event.server_name = None;
    for exception in &mut event.exception.values {
        if let Some(value) = &mut exception.value {
            *value = scrub::credentials(value).into_owned();
        }
    }
    // a log line has no frames for the loaded-library list to resolve
    if event.exception.values.is_empty() {
        event.debug_meta = Default::default();
    }
    // try_lock: a panic report can run on a thread that holds either
    if let Some(facts) = FACTS.try_lock_ignore_poison() {
        for (name, value) in facts.tags() {
            event
                .tags
                .entry(name.to_owned())
                .or_insert(value.to_owned());
        }
    }
    if !event.exception.values.is_empty() {
        event
            .tags
            .entry("category".to_owned())
            .or_insert("panic".to_owned());
    }
    if let Some(crumbs) = BREADCRUMBS.try_lock_ignore_poison() {
        event.breadcrumbs = crumbs.iter().cloned().collect::<Vec<_>>().into();
    }
    Some(event)
}

/// Sends envelopes only once the terms are accepted, session updates included.
struct GatedTransport;

struct Gated(Arc<dyn Transport>);

impl TransportFactory for GatedTransport {
    fn create_transport_with_options(&self, options: TransportOptions) -> Arc<dyn Transport> {
        Arc::new(Gated(
            DefaultTransportFactory.create_transport_with_options(options),
        ))
    }
}

impl Transport for Gated {
    fn send_envelope(&self, envelope: Envelope) {
        if CONSENT.load(Ordering::Relaxed) {
            self.0.send_envelope(envelope);
        }
    }

    fn flush(&self, timeout: Duration) -> bool {
        self.0.flush(timeout)
    }

    fn shutdown(&self, timeout: Duration) -> bool {
        self.0.shutdown(timeout)
    }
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
    let local_scene = FACTS.lock_ignore_poison().local_scene;
    let consent = CONSENT.load(Ordering::Relaxed);
    let decision = decide(
        level,
        target,
        &message,
        consent,
        local_scene,
        &mut DEBOUNCE.lock_ignore_poison(),
    );
    match decision {
        Decision::Event => {
            let event = Event {
                level: Severity::Error,
                message: Some(message),
                logger: Some(target.to_owned()),
                tags: [("category".to_owned(), category(target).to_owned())].into(),
                ..Default::default()
            };
            sentry::Hub::main().capture_event(event);
        }
        Decision::Breadcrumb => push_breadcrumb(
            &mut BREADCRUMBS.lock_ignore_poison(),
            Breadcrumb {
                category: Some(category(target).to_owned()),
                level: severity(level),
                message: Some(message),
                ..Default::default()
            },
        ),
        Decision::Drop => {}
    }
}

#[cfg(test)]
mod tests {
    use bevy::log::{
        error, tracing,
        tracing_subscriber::{layer::SubscriberExt, Registry},
        warn,
    };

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
            "dcl_types::interface",
        ] {
            assert_eq!(
                decided(Level::ERROR, target, "boom", true),
                Decision::Breadcrumb
            );
        }
        for target in ["dcl_deno_ipc", "dcl_types::other", "dcl"] {
            assert_eq!(decided(Level::ERROR, target, "boom", true), Decision::Event);
        }
    }

    #[test]
    fn a_panic_is_left_to_the_panic_hook() {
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
    fn breadcrumbs_keep_the_newest() {
        let mut crumbs = VecDeque::new();
        for i in 0..=MAX_BREADCRUMBS {
            let crumb = Breadcrumb {
                message: Some(i.to_string()),
                ..Default::default()
            };
            push_breadcrumb(&mut crumbs, crumb);
        }
        assert_eq!(crumbs.len(), MAX_BREADCRUMBS);
        assert_eq!(crumbs.front().unwrap().message.as_deref(), Some("1"));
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

    #[test]
    fn an_empty_dsn_is_none_and_a_bad_one_is_an_error() {
        assert!(dsn_of(None).unwrap().is_none());
        assert!(dsn_of(Some("")).unwrap().is_none());
        assert!(dsn_of(Some("not a dsn")).is_err());
        assert!(dsn_of(Some("https://publickey@o0.ingest.example.test/1"))
            .unwrap()
            .is_some());
    }

    // One static for the whole test binary: this is the only test that touches them.
    #[test]
    fn an_event_leaves_only_with_the_terms_and_carries_the_tags_and_breadcrumbs() {
        *FACTS.lock_ignore_poison() = Facts {
            session_id: "s".into(),
            wallet: "0xabc".into(),
            ..Facts::new()
        };
        push_breadcrumb(
            &mut BREADCRUMBS.lock_ignore_poison(),
            Breadcrumb {
                message: Some("before".into()),
                ..Default::default()
            },
        );
        let event = || Event {
            server_name: Some("a-machine".into()),
            tags: [("category".to_owned(), "ipfs".to_owned())].into(),
            ..Default::default()
        };

        set_consent(false);
        assert!(before_send(event()).is_none());

        set_consent(true);
        let sent = before_send(event()).unwrap();
        assert_eq!(sent.server_name, None);
        assert_eq!(sent.tags["category"], "ipfs");
        assert_eq!(sent.tags["session_id"], "s");
        assert_eq!(sent.tags["wallet"], "0xabc");
        assert_eq!(sent.breadcrumbs.values.len(), 1);
        assert_eq!(
            sent.breadcrumbs.values[0].message.as_deref(),
            Some("before")
        );

        let mut panic = event();
        panic.exception.values.push(sentry::protocol::Exception {
            ty: "panic".into(),
            value: Some("wss://host.example/room?access_token=abc123 failed".into()),
            ..Default::default()
        });
        let sent = before_send(panic).unwrap();
        let value = sent.exception.values[0].value.as_deref().unwrap();
        assert!(!value.contains("abc123"), "{value}");

        // through the layer: a scene's error line is a breadcrumb, a client's is not
        ENABLED.store(true, Ordering::Relaxed);
        let subscriber = Registry::default().with(layer());
        tracing::subscriber::with_default(subscriber, || {
            error!(target: SCENE_ERROR_TARGET, "scene broke");
            error!(target: "ipfs", "client broke");
            warn!(target: "ipfs", "client slow");
        });
        ENABLED.store(false, Ordering::Relaxed);
        let crumbs: Vec<_> = BREADCRUMBS
            .lock_ignore_poison()
            .iter()
            .map(|crumb| (crumb.level, crumb.message.clone().unwrap()))
            .collect();
        assert!(crumbs.contains(&(Severity::Error, "scene broke".to_owned())));
        assert!(crumbs.contains(&(Severity::Warning, "client slow".to_owned())));
        assert!(!crumbs.iter().any(|(_, message)| message == "client broke"));
        set_consent(false);
    }
}
