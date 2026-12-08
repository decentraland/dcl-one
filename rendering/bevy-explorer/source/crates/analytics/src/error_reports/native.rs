//! Sentry reports for the desktop build: error lines are events, warnings and info breadcrumbs.
//! Nothing leaves before the terms are accepted, and scene-code lines are never events.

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
    routing::{self, category, CONSENT, ENABLED, FACTS},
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

// Nothing to tell Sentry: the tags and the terms are read when an event is sent.
pub(super) fn tags_changed() {}

pub(super) fn consent_changed(_: bool) {}

pub(super) fn event(target: &str, message: String) {
    let event = Event {
        level: Severity::Error,
        message: Some(message),
        logger: Some(target.to_owned()),
        tags: [("category".to_owned(), category(target).to_owned())].into(),
        ..Default::default()
    };
    sentry::Hub::main().capture_event(event);
}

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
        error, tracing,
        tracing_subscriber::{layer::SubscriberExt, Registry},
        warn,
    };
    use console::log_ring::SCENE_ERROR_TARGET;

    use super::{
        super::routing::{layer, set_consent, Facts},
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
