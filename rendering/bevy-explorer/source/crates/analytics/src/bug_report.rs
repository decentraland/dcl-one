//! A player's bug report (`SystemApi::SendBugReport`), sent to Sentry User Feedback; the answer is
//! a [`BugReportResult`]. The player's words, the build and where the form was opened always go;
//! the session's details ([`SessionDetails`]) and the newest lines of the client's log
//! (`console::log_ring`) go only once the terms are accepted and while the player leaves the box
//! ticked.

use bevy::{
    diagnostic::{
        Diagnostic, DiagnosticMeasurement, DiagnosticPath, DiagnosticsStore, RegisterDiagnostic,
    },
    log::Level,
    platform::time::Instant,
    prelude::*,
    tasks::IoTaskPool,
};
use bevy_console::ConsoleCommand;
use chrono::{DateTime, Utc};
use common::{
    feature_flags::FeatureFlags,
    structs::AppConfig,
    sync::MutexExt,
    text::is_escaped_format_char,
    util::{reqwest_client, TaskCompat},
};
use console::{
    log_ring::{self, LogQuery},
    AddDebugSection, DebugSection, DoAddConsoleCommand,
};
use serde_json::{json, Value};
use std::{
    fmt,
    sync::{Arc, Mutex},
    time::Duration,
};
use system_bridge::{
    bug_report_limits::{BUG_REPORT_CONTACT_MAX, BUG_REPORT_MESSAGE_MAX, BUG_REPORT_SEND_MAX_MS},
    settings::Settings,
    BugReport, BugReportResult, BugReportSource, SystemApi,
};
use uuid::Uuid;

use crate::{
    data_definition::UNAUTHENTICATED,
    home_directory::hide_home_directory,
    segment_system::SegmentConfig,
    sentry_dsn::{Dsn, SentryDestination},
    session_details::SessionDetails,
};

/// The most bytes of log a report attaches.
const LOG_MAX_BYTES: usize = 1024 * 1024;
/// After a send that may have delivered its envelope, the time from its end before the next one
/// goes, so a HUD stuck in a loop cannot post megabyte envelopes.
const SEND_INTERVAL: Duration = Duration::from_secs(10);

/// A send's allowance for connecting and for Sentry's answer.
const SEND_TIMEOUT_BASE: Duration = Duration::from_secs(20);
/// The slowest upload a send allows for: a megabyte of log takes 32 s at it.
const SLOW_UPLOAD_BYTES_PER_SEC: usize = 32 * 1024;

const SENT: DiagnosticPath = DiagnosticPath::const_new("bug_report/sent");
const NOT_SENT: DiagnosticPath = DiagnosticPath::const_new("bug_report/not_sent");

/// How long a send of `body_len` bytes may take before the engine gives up on it, at most
/// [`BUG_REPORT_SEND_MAX_MS`].
fn send_timeout(body_len: usize) -> Duration {
    let upload = Duration::from_secs((body_len / SLOW_UPLOAD_BYTES_PER_SEC) as u64);
    (SEND_TIMEOUT_BASE + upload).min(Duration::from_millis(BUG_REPORT_SEND_MAX_MS))
}

pub(crate) struct BugReportPlugin;

impl Plugin for BugReportPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<SentryDestination>()
            .init_resource::<BugReportState>()
            .register_diagnostic(Diagnostic::new(SENT))
            .register_diagnostic(Diagnostic::new(NOT_SENT))
            .add_systems(Startup, warn_of_an_invalid_dsn)
            .add_systems(Update, (count_ended_sends, send_bug_reports).chain())
            .add_console_command::<BugReportDebug, _>(bug_report_debug)
            .add_debug_section(DebugSection {
                title: "Bug reports",
                query: "/debug_bug_report",
                fields: &[
                    ("Destination", "destination"),
                    ("Sent", "sent"),
                    ("Not sent", "failed"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

fn warn_of_an_invalid_dsn(destination: Res<SentryDestination>) {
    if *destination == SentryDestination::Invalid {
        warn!("the Sentry DSN is not an https one: bug reports are off");
    }
}

/// The session's sends.
#[derive(Resource, Default)]
struct BugReportState {
    /// The send under way, and how it ended once it has.
    in_flight: Option<Arc<Mutex<Option<SendEnd>>>>,
    /// When the last send ended whose envelope may have arrived.
    last_delivery: Option<Instant>,
}

/// How a send ended.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SendEnd {
    Sent(Instant),
    /// Not confirmed, with the envelope possibly delivered: Sentry answered with an error, or the
    /// request broke off after it connected.
    MayHaveArrived(Instant),
    NeverArrived,
}

/// A send's report of its end to [`BugReportState`]. Dropped without one (its task panicked), the
/// envelope may have arrived.
struct SendEndReporter(Arc<Mutex<Option<SendEnd>>>);

impl SendEndReporter {
    fn end(self, end: SendEnd) {
        *self.0.lock_ignore_poison() = Some(end);
    }
}

impl Drop for SendEndReporter {
    fn drop(&mut self) {
        self.0
            .lock_ignore_poison()
            .get_or_insert(SendEnd::MayHaveArrived(Instant::now()));
    }
}

impl BugReportState {
    fn start(&mut self) -> SendEndReporter {
        let end = Arc::new(Mutex::new(None));
        self.in_flight = Some(end.clone());
        SendEndReporter(end)
    }

    /// How the send under way ended, once: it is then no longer under way.
    fn take_end(&mut self) -> Option<SendEnd> {
        let end = (*self.in_flight.as_ref()?.lock_ignore_poison())?;
        self.in_flight = None;
        if let SendEnd::Sent(at) | SendEnd::MayHaveArrived(at) = end {
            self.last_delivery = Some(at);
        }
        Some(end)
    }

    /// Whether a send at `now` must wait: one is under way, or the last one whose envelope may have
    /// arrived ended under [`SEND_INTERVAL`] ago.
    fn must_wait(&self, now: Instant) -> bool {
        self.in_flight.is_some()
            || self
                .last_delivery
                .is_some_and(|at| now.saturating_duration_since(at) < SEND_INTERVAL)
    }
}

fn count_ended_sends(mut state: ResMut<BugReportState>, mut diagnostics: ResMut<DiagnosticsStore>) {
    if state.in_flight.is_none() {
        return;
    }
    let Some(end) = state.take_end() else {
        return;
    };
    let path = match end {
        SendEnd::Sent(_) => &SENT,
        SendEnd::MayHaveArrived(_) | SendEnd::NeverArrived => &NOT_SENT,
    };
    let value = send_count(&diagnostics, path) + 1.0;
    if let Some(diagnostic) = diagnostics.get_mut(path) {
        diagnostic.add_measurement(DiagnosticMeasurement {
            time: Instant::now(),
            value,
        });
    }
}

/// The sends counted under `path` this session.
fn send_count(diagnostics: &DiagnosticsStore, path: &DiagnosticPath) -> f64 {
    diagnostics
        .get(path)
        .and_then(Diagnostic::value)
        .unwrap_or(0.0)
}

/// Why a send did not end with Sentry taking the report.
#[derive(Debug)]
enum SendError {
    /// No connection was made: nothing was delivered.
    Unreached(String),
    /// The request broke off or timed out: the envelope may have arrived.
    Unanswered(String),
    /// Sentry answered with this HTTP status.
    Rejected(u16),
}

impl SendError {
    fn may_have_arrived(&self) -> bool {
        !matches!(self, Self::Unreached(_))
    }
}

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Unreached(e) => write!(f, "Sentry could not be reached: {e}"),
            Self::Unanswered(e) => {
                write!(f, "Sentry did not answer; the report may have arrived: {e}")
            }
            Self::Rejected(status) => write!(f, "Sentry answered {status}"),
        }
    }
}

/// The bug report destination and this session's outcomes
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_bug_report")]
struct BugReportDebug;

fn bug_report_debug(
    mut cmd: ConsoleCommand<BugReportDebug>,
    destination: Res<SentryDestination>,
    diagnostics: Res<DiagnosticsStore>,
) {
    let Some(Ok(_)) = cmd.take() else { return };
    let destination = match &*destination {
        SentryDestination::Project(dsn) => dsn.envelope_url.as_str(),
        SentryDestination::Invalid => "none (the Sentry DSN is invalid)",
        SentryDestination::Unset => "none (no Sentry DSN)",
    };
    cmd.reply_ok(
        json!({
            "destination": destination,
            "sent": send_count(&diagnostics, &SENT) as u64,
            "failed": send_count(&diagnostics, &NOT_SENT) as u64,
        })
        .to_string(),
    );
}

/// The report trimmed, or why it cannot be sent as it is. The email's form is not checked: the team
/// only reads it.
fn validate(mut report: BugReport) -> Result<BugReport, String> {
    report.message = report.message.trim().to_owned();
    report.contact = report
        .contact
        .map(|c| c.trim().to_owned())
        .filter(|c| !c.is_empty());
    if report.message.is_empty() {
        return Err("the description is empty".to_owned());
    }
    if report.message.chars().count() > BUG_REPORT_MESSAGE_MAX {
        return Err(format!(
            "the description is longer than {BUG_REPORT_MESSAGE_MAX} characters"
        ));
    }
    if let Some(contact) = &report.contact {
        if contact.chars().count() > BUG_REPORT_CONTACT_MAX {
            return Err(format!(
                "the email is longer than {BUG_REPORT_CONTACT_MAX} characters"
            ));
        }
        if contact.chars().any(is_escaped_format_char) {
            return Err("the email has control or text direction characters".to_owned());
        }
    }
    Ok(report)
}

fn source_name(source: BugReportSource) -> &'static str {
    match source {
        BugReportSource::System => "system",
        BugReportSource::Lobby => "lobby",
        BugReportSource::Loading => "loading",
        BugReportSource::Debug => "debug",
    }
}

/// The build a report came from, sent with every report.
struct Build {
    version: String,
    environment: String,
    renderer: String,
}

/// The session's details and its log, sent only with consent.
struct Session {
    details: SessionDetails,
    log: String,
}

/// The Sentry envelope: a feedback item, with the session's details and its log as an attachment
/// when `session` is given.
fn envelope(
    report: &BugReport,
    build: &Build,
    session: Option<&Session>,
    event_id: &str,
    now: DateTime<Utc>,
) -> Vec<u8> {
    let source = source_name(report.source);
    let mut feedback = json!({
        "message": report.message,
        "source": source,
    });
    if let Some(contact) = &report.contact {
        feedback["contact_email"] = contact.clone().into();
    }
    let mut item = json!({
        "event_id": event_id,
        "timestamp": now.timestamp_millis() as f64 / 1000.0,
        "platform": "other",
        "level": "info",
        "release": build.version,
        "environment": build.environment,
        "tags": {
            "renderer": build.renderer,
            "source": source,
            "logs": session.is_some().to_string(),
        },
        "contexts": { "feedback": feedback },
    });
    if let Some(Session { details, .. }) = session {
        let common = &details.common;
        let flags = details.feature_flags.as_ref();
        item["tags"]["realm"] = common.realm.clone().into();
        item["tags"]["guest"] = common.dcl_is_guest.to_string().into();
        item["contexts"]["explorer"] = json!({
            "session_id": common.session_id,
            "realm": common.realm,
            "position": common.position,
            "is_local_scene": common.is_local_scene,
            "feature_flags": flags.map(|report| &report.flags),
            "feature_flags_override": flags.map(|report| &report.overrides),
            "settings_changed": details.settings_changed,
        });
        if common.dcl_eth_address != UNAUTHENTICATED {
            item["user"] = json!({ "id": common.dcl_eth_address });
        }
    }
    let item = item.to_string();

    let log = session.map(|session| session.log.as_str());
    let mut out = Vec::with_capacity(item.len() + log.map_or(0, str::len) + 512);
    let header = json!({ "event_id": event_id, "sent_at": now.to_rfc3339() });
    out.extend_from_slice(header.to_string().as_bytes());
    out.push(b'\n');
    push_item(&mut out, json!({ "type": "feedback" }), item.as_bytes());
    if let Some(log) = log {
        push_item(
            &mut out,
            json!({
                "type": "attachment",
                "filename": "explorer.log",
                "content_type": "text/plain",
                "attachment_type": "event.attachment",
            }),
            log.as_bytes(),
        );
    }
    out
}

fn push_item(out: &mut Vec<u8>, mut header: Value, payload: &[u8]) {
    header["length"] = payload.len().into();
    out.extend_from_slice(header.to_string().as_bytes());
    out.push(b'\n');
    out.extend_from_slice(payload);
    out.push(b'\n');
}

/// The newest lines of the client's log that fit [`LOG_MAX_BYTES`], credentials redacted and the
/// home directory as `~`.
fn client_log() -> String {
    let page = log_ring::read_many(
        Vec::new(),
        &LogQuery {
            client: true,
            client_info: true,
            since: None,
            min: Level::INFO,
            count: None,
            max_bytes: Some(LOG_MAX_BYTES),
        },
    );
    hide_home_directory(page.render())
}

/// Posts the envelope.
async fn send(dsn: &Dsn, body: Vec<u8>) -> Result<(), SendError> {
    let timeout = send_timeout(body.len());
    let response = reqwest_client()
        .post(&dsn.envelope_url)
        .header("X-Sentry-Auth", dsn.auth_header())
        .body(body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            // the browser does not tell a failed connection from a broken one
            #[cfg(target_arch = "wasm32")]
            let connected = true;
            #[cfg(not(target_arch = "wasm32"))]
            let connected = !e.is_connect();
            let reason = e.without_url().to_string();
            match connected {
                true => SendError::Unanswered(reason),
                false => SendError::Unreached(reason),
            }
        })?;
    let status = response.status();
    match status.is_success() {
        true => Ok(()),
        false => Err(SendError::Rejected(status.as_u16())),
    }
}

#[allow(clippy::too_many_arguments)]
fn send_bug_reports(
    mut events: EventReader<SystemApi>,
    config: Res<SegmentConfig>,
    app_config: Res<AppConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
    destination: Res<SentryDestination>,
    mut state: ResMut<BugReportState>,
) {
    for event in events.read() {
        let SystemApi::SendBugReport(report, response) = event else {
            continue;
        };
        let report = match validate(report.clone()) {
            Ok(report) => report,
            Err(reason) => {
                response.send(BugReportResult::Refused { reason });
                continue;
            }
        };
        let SentryDestination::Project(dsn) = destination.clone() else {
            response.send(BugReportResult::Refused {
                reason: "this run has no bug report destination (Sentry DSN)".to_owned(),
            });
            continue;
        };
        if state.must_wait(Instant::now()) {
            response.send(BugReportResult::Failed {
                reason: "another report is being sent or went out seconds ago; try again shortly"
                    .to_owned(),
            });
            continue;
        }
        let reporter = state.start();

        // nothing about the session is read before the terms are accepted or without the box
        let details = (report.include_session_details && app_config.terms_accepted())
            .then(|| SessionDetails::new(&config, &flags, &settings));
        let common = config.common();
        let build = Build {
            version: common.renderer_version.clone(),
            environment: common.environment.clone(),
            renderer: common.dcl_renderer_type.clone(),
        };
        let event_id = Uuid::new_v4().simple().to_string();
        let now = Utc::now();
        let response = response.clone();
        IoTaskPool::get()
            .spawn_compat(async move {
                let session = details.map(|details| Session {
                    details,
                    log: client_log(),
                });
                let body = envelope(&report, &build, session.as_ref(), &event_id, now);
                info!(
                    "sending a bug report ({} bytes, session details {}) from {}",
                    body.len(),
                    session.is_some(),
                    source_name(report.source)
                );
                let sent = send(&dsn, body).await;
                reporter.end(match &sent {
                    Ok(()) => SendEnd::Sent(Instant::now()),
                    Err(e) if e.may_have_arrived() => SendEnd::MayHaveArrived(Instant::now()),
                    Err(_) => SendEnd::NeverArrived,
                });
                response.send(match sent {
                    Ok(()) => BugReportResult::Sent { id: event_id },
                    Err(e) => {
                        warn!("bug report not sent: {e}");
                        BugReportResult::Failed {
                            reason: e.to_string(),
                        }
                    }
                });
            })
            .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{data_definition::SegmentEventCommonExplorerFields, session_details::FlagsReport};

    fn report(message: &str, contact: Option<&str>) -> BugReport {
        BugReport {
            message: message.into(),
            contact: contact.map(Into::into),
            include_session_details: true,
            source: BugReportSource::System,
        }
    }

    #[test]
    fn a_report_needs_a_description_within_the_limits() {
        assert_eq!(
            validate(report("  fell through the floor ", Some(" "))),
            Ok(report("fell through the floor", None))
        );
        assert!(validate(report("  ", None)).is_err());
        assert!(validate(report(&"é".repeat(BUG_REPORT_MESSAGE_MAX), None)).is_ok());
        assert!(validate(report(&"é".repeat(BUG_REPORT_MESSAGE_MAX + 1), None)).is_err());
    }

    #[test]
    fn a_contact_is_bounded_and_holds_no_control_or_bidi_character() {
        assert!(validate(report("x", Some("jane.doe@example.com"))).is_ok());
        let long = "a".repeat(BUG_REPORT_CONTACT_MAX + 1);
        for contact in [
            long.as_str(),
            "jane\u{0}@example.com",
            "jane\n@example.com",
            "jane\u{202e}@example.com",
        ] {
            assert!(validate(report("x", Some(contact))).is_err(), "{contact:?}");
        }
    }

    // The answer the HUD reads (library/explorer-core/engine/generated/BugReportResult.ts).
    #[test]
    fn the_answer_is_tagged_by_status() {
        let sent = serde_json::to_value(BugReportResult::Sent { id: "e1".into() }).unwrap();
        assert_eq!(sent["status"], "sent");
        assert_eq!(sent["id"], "e1");
        let refused = serde_json::to_value(BugReportResult::Refused {
            reason: "no".into(),
        })
        .unwrap();
        assert_eq!(refused["status"], "refused");
        assert_eq!(refused["reason"], "no");
    }

    #[test]
    fn a_send_waits_for_one_under_way_or_just_delivered() {
        let mut state = BugReportState::default();
        let start = Instant::now();
        assert!(!state.must_wait(start));

        let reporter = state.start();
        assert_eq!(state.take_end(), None);
        assert!(state.must_wait(start + SEND_INTERVAL * 3));
        reporter.end(SendEnd::NeverArrived);
        assert_eq!(state.take_end(), Some(SendEnd::NeverArrived));
        assert_eq!(state.take_end(), None);
        assert!(!state.must_wait(start));

        for end in [SendEnd::Sent(start), SendEnd::MayHaveArrived(start)] {
            state.start().end(end);
            assert_eq!(state.take_end(), Some(end));
            assert!(state.must_wait(start + Duration::from_secs(1)));
            assert!(!state.must_wait(start + SEND_INTERVAL));
        }
    }

    #[test]
    fn a_send_dropped_without_an_end_does_not_hold_the_next_for_ever() {
        let mut state = BugReportState::default();
        drop(state.start());
        assert!(matches!(state.take_end(), Some(SendEnd::MayHaveArrived(_))));
        assert!(!state.must_wait(Instant::now() + SEND_INTERVAL));
    }

    #[test]
    fn ended_sends_are_counted_once() {
        let mut app = App::new();
        app.init_resource::<BugReportState>()
            .register_diagnostic(Diagnostic::new(SENT))
            .register_diagnostic(Diagnostic::new(NOT_SENT))
            .add_systems(Update, count_ended_sends);
        let mut end = |end| {
            let reporter = app.world_mut().resource_mut::<BugReportState>().start();
            app.update();
            reporter.end(end);
            app.update();
            app.update();
        };
        end(SendEnd::Sent(Instant::now()));
        end(SendEnd::Sent(Instant::now()));
        end(SendEnd::NeverArrived);
        let diagnostics = app.world().resource::<DiagnosticsStore>();
        assert_eq!(send_count(diagnostics, &SENT), 2.0);
        assert_eq!(send_count(diagnostics, &NOT_SENT), 1.0);
    }

    #[test]
    fn only_a_send_that_never_connected_is_undelivered() {
        assert!(!SendError::Unreached("dns".into()).may_have_arrived());
        assert!(SendError::Unanswered("reset".into()).may_have_arrived());
        assert!(SendError::Rejected(429).may_have_arrived());
    }

    // The HUD waits for the maximum, so a full log on the slowest link must fit under it.
    #[test]
    fn the_time_allowed_grows_with_the_body_up_to_the_maximum() {
        let max = Duration::from_millis(BUG_REPORT_SEND_MAX_MS);
        assert_eq!(send_timeout(0), SEND_TIMEOUT_BASE);
        let full_report = LOG_MAX_BYTES + 64 * 1024;
        assert_eq!(
            send_timeout(full_report),
            SEND_TIMEOUT_BASE + Duration::from_secs(34)
        );
        assert!(send_timeout(full_report) < max);
        assert_eq!(send_timeout(usize::MAX), max);
    }

    fn lines(envelope: &[u8]) -> Vec<String> {
        String::from_utf8(envelope.to_vec())
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    // The envelope Sentry ingests: its header, the feedback event with the player's words and,
    // with consent, the session's details and the log as an attachment whose declared length is
    // its bytes. Without consent neither the wallet nor the session's whereabouts go.
    #[test]
    fn the_envelope_carries_the_session_only_with_consent() {
        let mut common =
            SegmentEventCommonExplorerFields::new("s-1".into(), "1.2.3".into(), None, "dev");
        common.dcl_eth_address = "0xabc".into();
        common.realm = "main".into();
        let build = Build {
            version: "1.2.3".into(),
            environment: "dev".into(),
            renderer: "bevy".into(),
        };
        let log = "INFO a\nWARN b\n";
        let session = Session {
            details: SessionDetails {
                common,
                feature_flags: Some(FlagsReport {
                    flags: "flag-a".into(),
                    overrides: "flag-b".into(),
                }),
                settings_changed: Default::default(),
            },
            log: log.into(),
        };
        let report = report("stuck", Some("player@example.com"));
        let now = DateTime::parse_from_rfc3339("2026-12-03T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let body = envelope(&report, &build, Some(&session), "e1", now);
        let lines = lines(&body);
        let header: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(header["event_id"], "e1");
        let item_header: Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(item_header["type"], "feedback");
        assert_eq!(item_header["length"], lines[2].len());
        let event: Value = serde_json::from_str(&lines[2]).unwrap();
        assert_eq!(event["contexts"]["feedback"]["message"], "stuck");
        assert_eq!(
            event["contexts"]["feedback"]["contact_email"],
            "player@example.com"
        );
        assert_eq!(event["contexts"]["feedback"]["source"], "system");
        assert_eq!(event["contexts"]["explorer"]["session_id"], "s-1");
        assert_eq!(event["contexts"]["explorer"]["feature_flags"], "flag-a");
        assert_eq!(
            event["contexts"]["explorer"]["feature_flags_override"],
            "flag-b"
        );
        assert_eq!(event["user"]["id"], "0xabc");
        assert_eq!(event["release"], "1.2.3");
        assert_eq!(event["tags"]["realm"], "main");
        assert_eq!(event["tags"]["logs"], "true");
        let attachment: Value = serde_json::from_str(&lines[3]).unwrap();
        assert_eq!(attachment["type"], "attachment");
        assert_eq!(attachment["filename"], "explorer.log");
        assert_eq!(attachment["length"], log.len());
        // the log as it is, then the newline that ends every item
        assert!(body.ends_with(format!("{log}\n").as_bytes()));

        let lines = self::lines(&envelope(&report, &build, None, "e2", now));
        assert_eq!(lines.len(), 3);
        let event: Value = serde_json::from_str(&lines[2]).unwrap();
        assert!(event.get("user").is_none());
        assert!(event["contexts"].get("explorer").is_none());
        assert!(event["tags"].get("realm").is_none());
        assert_eq!(event["tags"]["logs"], "false");
        assert_eq!(event["release"], "1.2.3");
    }
}
