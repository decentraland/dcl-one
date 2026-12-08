//! Sentry reports for the desktop build: a panic is the only event, log lines are breadcrumbs.
//! Nothing leaves before the terms are accepted.

use std::{
    collections::VecDeque,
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
// `log_panics` logs a panic under this target, and the panic hook already reports it.
const PANIC_TARGET: &str = "panic";

static ENABLED: AtomicBool = AtomicBool::new(false);
static CONSENT: AtomicBool = AtomicBool::new(false);
static FACTS: Mutex<Facts> = Mutex::new(Facts::new());
static BREADCRUMBS: Mutex<VecDeque<Breadcrumb>> = Mutex::new(VecDeque::new());

/// What the tags of an event are made of.
struct Facts {
    session_id: String,
    catalyst_url: String,
    content_url: String,
    lambda_url: String,
    wallet: String,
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

/// Error, warn and info lines are breadcrumbs, except the line a panic logs.
fn is_breadcrumb(level: Level, target: &str) -> bool {
    target != PANIC_TARGET && level <= Level::INFO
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
    FACTS.lock_ignore_poison().wallet = player.wallet;
}

pub fn set_scene(scene: Option<SceneTags>) {
    FACTS.lock_ignore_poison().scene = scene.map(|scene| SceneTags {
        name: clip(&scene.name, 100),
        ..scene
    });
}

/// Adds the tags and breadcrumbs to a panic, and drops it until the terms are accepted.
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
    // try_lock: a panic report can run on a thread that holds either
    if let Some(facts) = FACTS.try_lock_ignore_poison() {
        for (name, value) in facts.tags() {
            event
                .tags
                .entry(name.to_owned())
                .or_insert(value.to_owned());
        }
    }
    event
        .tags
        .entry("category".to_owned())
        .or_insert("panic".to_owned());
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
        if !is_breadcrumb(level, target) {
            return;
        }
        push_breadcrumb(
            &mut BREADCRUMBS.lock_ignore_poison(),
            Breadcrumb {
                category: Some(category(target).to_owned()),
                level: severity(level),
                message: Some(clip(&scrub::credentials(&fields.message()), MAX_CHARS)),
                ..Default::default()
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use bevy::log::{
        error, info, tracing,
        tracing_subscriber::{layer::SubscriberExt, Registry},
        warn,
    };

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
    fn a_panic_is_left_to_the_panic_hook() {
        assert!(!is_breadcrumb(Level::ERROR, PANIC_TARGET));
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

    /// Counts what the client hands to its transport instead of sending it.
    struct Sent(Arc<Mutex<Vec<Envelope>>>);

    impl TransportFactory for Sent {
        fn create_transport_with_options(&self, _: TransportOptions) -> Arc<dyn Transport> {
            Arc::new(Sent(self.0.clone()))
        }
    }

    impl Transport for Sent {
        fn send_envelope(&self, envelope: Envelope) {
            self.0.lock_ignore_poison().push(envelope);
        }
    }

    // One static for the whole test binary: this is the only test that touches them.
    #[test]
    fn only_a_panic_leaves_with_the_terms_and_carries_the_tags_and_breadcrumbs() {
        *FACTS.lock_ignore_poison() = Facts {
            session_id: "s".into(),
            wallet: "0xabc".into(),
            ..Facts::new()
        };
        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut options = ClientOptions::new()
            .max_breadcrumbs(0)
            .before_send(before_send)
            .transport(Sent(sent.clone()));
        options.dsn = Some(
            dsn_of(Some("https://publickey@o0.ingest.example.test/1"))
                .unwrap()
                .unwrap(),
        );
        let hub = Arc::new(sentry::Hub::new(
            Some(Arc::new(Client::with_options(options))),
            Default::default(),
        ));
        let panic = || {
            let mut event = Event {
                server_name: Some("a-machine".into()),
                ..Default::default()
            };
            event.exception.values.push(sentry::protocol::Exception {
                ty: "panic".into(),
                value: Some("wss://host.example/room?access_token=abc123 failed".into()),
                ..Default::default()
            });
            event
        };

        // through the layer: every error, warn and info line is a breadcrumb, none is sent
        ENABLED.store(true, Ordering::Relaxed);
        let subscriber = Registry::default().with(layer());
        sentry::Hub::run(hub.clone(), || {
            tracing::subscriber::with_default(subscriber, || {
                error!(target: "ipfs", "client broke");
                warn!(target: "ipfs", "client slow");
                info!(target: "ipfs", "client busy");
                error!(target: PANIC_TARGET, "panicked at src/lib.rs");
            });
        });
        ENABLED.store(false, Ordering::Relaxed);
        let crumbs: Vec<_> = BREADCRUMBS
            .lock_ignore_poison()
            .iter()
            .map(|crumb| (crumb.level, crumb.message.clone().unwrap()))
            .collect();
        assert_eq!(
            crumbs,
            [
                (Severity::Error, "client broke".to_owned()),
                (Severity::Warning, "client slow".to_owned()),
                (Severity::Info, "client busy".to_owned()),
            ]
        );
        assert!(sent.lock_ignore_poison().is_empty());

        set_consent(false);
        assert!(before_send(panic()).is_none());
        hub.capture_event(panic());
        assert!(sent.lock_ignore_poison().is_empty());

        set_consent(true);
        hub.capture_event(panic());
        let envelopes = sent.lock_ignore_poison();
        assert_eq!(envelopes.len(), 1);
        let event = envelopes[0].event().unwrap();
        assert_eq!(event.server_name, None);
        assert_eq!(event.tags["category"], "panic");
        assert_eq!(event.tags["session_id"], "s");
        assert_eq!(event.tags["wallet"], "0xabc");
        assert_eq!(event.breadcrumbs.values.len(), 3);
        let value = event.exception.values[0].value.as_deref().unwrap();
        assert!(!value.contains("abc123"), "{value}");
        set_consent(false);
    }
}
