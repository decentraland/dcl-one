//! Sentry reports for the desktop build: a panic is the only event, log lines are breadcrumbs.
//! Nothing leaves before the terms are accepted.

use std::{
    collections::VecDeque,
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};

use bevy::log::Level;
use common::{scrub, sync::MutexExt};
use sentry::{
    protocol::{Event, Level as Severity},
    transports::DefaultTransportFactory,
    types::{Dsn, ParseDsnError},
    Breadcrumb, Client, ClientOptions, Envelope, SessionMode, Transport, TransportFactory,
    TransportOptions,
};

use super::{
    routing::{self, category, CONSENT, ENABLED, FACTS, PANICS},
    Settings,
};

// One build-time value, like the Segment write key; unset, nothing here runs.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");
// As many as Sentry's own default.
const MAX_BREADCRUMBS: usize = 100;

static BREADCRUMBS: Mutex<VecDeque<Breadcrumb>> = Mutex::new(VecDeque::new());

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
    routing::load(&settings);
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

/// Adds the tags and breadcrumbs to a panic, and drops it until the terms are accepted.
fn before_send(mut event: Event<'static>) -> Option<Event<'static>> {
    if !CONSENT.load(Ordering::Relaxed) {
        return None;
    }
    PANICS.fetch_add(1, Ordering::Relaxed);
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

// Nothing to tell Sentry: the tags and the terms are read when an event is sent.
pub(super) fn tags_changed() {}

pub(super) fn consent_changed(_: bool) {}

pub(super) fn breadcrumb(level: Level, target: &str, message: String) {
    let Some(mut crumbs) = routing::lock(&BREADCRUMBS) else {
        return;
    };
    push_breadcrumb(
        &mut crumbs,
        Breadcrumb {
            category: Some(category(target).to_owned()),
            level: severity(level),
            message: Some(message),
            ..Default::default()
        },
    );
}

#[cfg(test)]
mod tests {
    use bevy::log::{
        error, info, tracing,
        tracing_subscriber::{layer::SubscriberExt, Registry},
        warn,
    };

    use super::{
        super::routing::{layer, set_consent, Facts, PANIC_TARGET},
        *,
    };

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
        assert_eq!(PANICS.load(Ordering::Relaxed), 1);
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
