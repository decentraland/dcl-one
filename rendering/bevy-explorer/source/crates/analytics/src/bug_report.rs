//! A player's bug report (`SystemApi::SendBugReport`), sent to Sentry User Feedback; the answer is
//! a [`BugReportResult`]. The player's words, the build and where the form was opened always go;
//! the session's details (wallet, realm, position, flags, settings) and the newest lines of its
//! log ([`crate::log_tail`]) go only when the player leaves the box ticked.

use bevy::{platform::time::Instant, prelude::*, tasks::IoTaskPool};
use bevy_console::ConsoleCommand;
use chrono::{DateTime, Utc};
use common::{
    feature_flags::{FeatureFlags, FlagsSource},
    sync::MutexExt,
    util::{reqwest_client, TaskCompat},
};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use serde_json::{json, Value};
use std::{
    fmt,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use system_bridge::{settings::Settings, BugReport, BugReportResult, BugReportSource, SystemApi};
use uuid::Uuid;

use crate::{
    data_definition::{SegmentEventCommonExplorerFields, UNAUTHENTICATED},
    log_tail::{log_tail, log_tail_len},
    segment_system::SegmentConfig,
    settings_snapshot::snapshot,
};

/// The Sentry project bug reports go to, as its client key (DSN). Unset or empty, every report
/// is refused, no log tail is kept, and the HUD offers the help page instead.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");

/// Sentry's own limit on a feedback message.
const MESSAGE_MAX_CHARS: usize = 4096;
/// The longest email address there is.
const CONTACT_MAX_CHARS: usize = 254;
/// After a send that may have delivered its envelope, the time from its end before the next one
/// goes, so a HUD stuck in a loop cannot post megabyte envelopes. A send in flight holds the next
/// one too; a send that never reached Sentry does not.
const SEND_INTERVAL: Duration = Duration::from_secs(10);

/// A send's allowance for connecting and for Sentry's answer.
const SEND_TIMEOUT_BASE: Duration = Duration::from_secs(20);
/// The slowest upload a send allows for: a megabyte of log takes 32 s at it.
const SLOW_UPLOAD_BYTES_PER_SEC: usize = 32 * 1024;

/// How long a send of `body_len` bytes may take before the engine gives up on it.
fn send_timeout(body_len: usize) -> Duration {
    SEND_TIMEOUT_BASE + Duration::from_secs((body_len / SLOW_UPLOAD_BYTES_PER_SEC) as u64)
}

pub(crate) struct BugReportPlugin;

impl Plugin for BugReportPlugin {
    fn build(&self, app: &mut App) {
        if Dsn::invalid() {
            warn!("BEVY_SENTRY_DSN is set but is not an https Sentry DSN: bug reports are off");
        }
        app.init_resource::<BugReportState>()
            .add_systems(Update, send_bug_reports)
            .add_console_command::<BugReportDebug, _>(bug_report_debug)
            .add_debug_section(DebugSection {
                title: "Bug reports",
                query: "/debug_bug_report",
                fields: &[
                    ("Destination", "destination"),
                    ("Log held (bytes)", "logBytes"),
                    ("Sent", "sent"),
                    ("Not sent", "failed"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Whether this build has somewhere to send reports.
pub(crate) fn destination_configured() -> bool {
    Dsn::configured().is_some()
}

/// The session's sends: where the last one got to, and how they ended.
#[derive(Resource, Default)]
struct BugReportState {
    last_send: Option<Arc<Mutex<SendState>>>,
    outcomes: Arc<Outcomes>,
}

/// Where one send got to.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SendState {
    InFlight,
    /// It ended at this time with the envelope possibly delivered: Sentry answered, whatever it
    /// said, or stopped answering after the upload began.
    MayHaveArrived(Instant),
    /// It ended before anything was delivered.
    NeverArrived,
}

/// Why a send did not end with Sentry taking the report.
#[derive(Debug)]
enum SendError {
    /// The request failed before Sentry answered: nothing was delivered.
    Unreached(String),
    /// No answer within [`send_timeout`]: the envelope may have arrived.
    Unanswered,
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
            Self::Unanswered => write!(
                f,
                "Sentry did not answer in time; the report may have arrived"
            ),
            Self::Rejected(status) => write!(f, "Sentry answered {status}"),
        }
    }
}

#[derive(Default)]
struct Outcomes {
    sent: AtomicU32,
    failed: AtomicU32,
}

impl BugReportState {
    /// Whether a send at `now` must wait: the last one is in flight, or ended under
    /// [`SEND_INTERVAL`] ago with its envelope possibly delivered.
    fn must_wait(&self, now: Instant) -> bool {
        let Some(last) = &self.last_send else {
            return false;
        };
        match *last.lock_ignore_poison() {
            SendState::InFlight => true,
            SendState::MayHaveArrived(ended) => {
                now.saturating_duration_since(ended) < SEND_INTERVAL
            }
            SendState::NeverArrived => false,
        }
    }
}

/// The bug report destination, the log held for a report and this session's outcomes
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_bug_report")]
struct BugReportDebug;

fn bug_report_debug(mut cmd: ConsoleCommand<BugReportDebug>, state: Res<BugReportState>) {
    let Some(Ok(_)) = cmd.take() else { return };
    let destination = match Dsn::configured() {
        Some(dsn) => dsn.envelope_url,
        None if Dsn::invalid() => "none (BEVY_SENTRY_DSN invalid)".to_owned(),
        None => "none (BEVY_SENTRY_DSN unset)".to_owned(),
    };
    cmd.reply_ok(
        json!({
            "destination": destination,
            "logBytes": log_tail_len(),
            "sent": state.outcomes.sent.load(Ordering::Relaxed),
            "failed": state.outcomes.failed.load(Ordering::Relaxed),
        })
        .to_string(),
    );
}

/// Where a DSN sends envelopes, and the key that authorizes them.
#[derive(Debug, PartialEq)]
struct Dsn {
    envelope_url: String,
    public_key: String,
}

impl Dsn {
    /// `https://{public_key}@{host}[/{path}]/{project_id}`: only https, since a report can carry
    /// the session's log.
    fn parse(dsn: &str) -> Option<Self> {
        let rest = dsn.trim().strip_prefix("https://")?;
        let (public_key, rest) = rest.split_once('@')?;
        let public_key = public_key.split(':').next()?;
        let (host_and_path, project_id) = rest.trim_end_matches('/').rsplit_once('/')?;
        if public_key.is_empty()
            || host_and_path.is_empty()
            || project_id.is_empty()
            || !project_id.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        Some(Self {
            envelope_url: format!("https://{host_and_path}/api/{project_id}/envelope/"),
            public_key: public_key.to_owned(),
        })
    }

    fn configured() -> Option<Self> {
        DSN.filter(|dsn| !dsn.trim().is_empty())
            .and_then(Self::parse)
    }

    /// The build sets a DSN this cannot parse.
    fn invalid() -> bool {
        DSN.is_some_and(|dsn| !dsn.trim().is_empty() && Self::parse(dsn).is_none())
    }

    /// Sentry's auth header, which keeps the key out of the URL and so out of any error that
    /// prints the URL.
    fn auth_header(&self) -> String {
        format!(
            "Sentry sentry_version=7, sentry_key={}, sentry_client=dcl-bevy-explorer/1",
            self.public_key
        )
    }
}

/// A plausible email: something, an at sign, a host with a dot, no spaces. The team only reads it.
fn is_contact_email(value: &str) -> bool {
    let Some((local, host)) = value.split_once('@') else {
        return false;
    };
    !value.chars().any(char::is_whitespace)
        && !local.is_empty()
        && !host.contains('@')
        && host
            .split_once('.')
            .is_some_and(|(name, tld)| !name.is_empty() && !tld.is_empty())
}

/// The report trimmed, or why it cannot be sent as it is.
fn validate(mut report: BugReport) -> Result<BugReport, String> {
    report.message = report.message.trim().to_owned();
    report.contact = report
        .contact
        .map(|c| c.trim().to_owned())
        .filter(|c| !c.is_empty());
    if report.message.is_empty() {
        return Err("the description is empty".to_owned());
    }
    if report.message.chars().count() > MESSAGE_MAX_CHARS {
        return Err(format!(
            "the description is longer than {MESSAGE_MAX_CHARS} characters"
        ));
    }
    if let Some(contact) = &report.contact {
        if contact.chars().count() > CONTACT_MAX_CHARS || !is_contact_email(contact) {
            return Err("the email is not an email address".to_owned());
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

/// What the report says about the session besides the player's own words; sent only with the
/// player's consent.
struct SessionContext {
    feature_flags: Option<String>,
    settings_changed: serde_json::Map<String, Value>,
}

/// The Sentry envelope: a feedback item, with the session's details and its log as an attachment
/// when `session` is given.
fn envelope(
    report: &BugReport,
    common: &SegmentEventCommonExplorerFields,
    session: Option<(&SessionContext, &str)>,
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
        "release": common.renderer_version,
        "environment": common.environment,
        "tags": {
            "renderer": common.dcl_renderer_type,
            "source": source,
            "logs": session.is_some().to_string(),
        },
        "contexts": { "feedback": feedback },
    });
    if let Some((session, _)) = session {
        item["tags"]["realm"] = common.realm.clone().into();
        item["tags"]["guest"] = common.dcl_is_guest.to_string().into();
        item["contexts"]["explorer"] = json!({
            "session_id": common.session_id,
            "realm": common.realm,
            "position": common.position,
            "is_local_scene": common.is_local_scene,
            "feature_flags": session.feature_flags,
            "settings_changed": session.settings_changed,
        });
        if common.dcl_eth_address != UNAUTHENTICATED {
            item["user"] = json!({ "id": common.dcl_eth_address });
        }
    }
    let item = item.to_string();

    let log = session.map(|(_, log)| log);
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

/// Posts the envelope.
async fn send(dsn: Dsn, body: Vec<u8>) -> Result<(), SendError> {
    let timeout = send_timeout(body.len());
    let response = reqwest_client()
        .post(&dsn.envelope_url)
        .header("X-Sentry-Auth", dsn.auth_header())
        .body(body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| match e.is_timeout() {
            true => SendError::Unanswered,
            false => SendError::Unreached(e.without_url().to_string()),
        })?;
    let status = response.status();
    match status.is_success() {
        true => Ok(()),
        false => Err(SendError::Rejected(status.as_u16())),
    }
}

fn send_bug_reports(
    mut events: EventReader<SystemApi>,
    config: Res<SegmentConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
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
        let Some(dsn) = Dsn::configured() else {
            response.send(BugReportResult::Refused {
                reason: "this build has no bug report destination (BEVY_SENTRY_DSN)".to_owned(),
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
        let progress = Arc::new(Mutex::new(SendState::InFlight));
        state.last_send = Some(progress.clone());

        // nothing about the session is read without the player's consent; here only what the
        // copies need, and the log's text and the envelope are written in the send's task
        let session = report.include_session_details.then(|| {
            let context = SessionContext {
                feature_flags: (flags.source() != FlagsSource::Pending).then(|| flags.report()),
                settings_changed: snapshot(&settings),
            };
            (context, log_tail())
        });
        let common = config.common().clone();
        let event_id = Uuid::new_v4().simple().to_string();
        let now = Utc::now();
        let outcomes = state.outcomes.clone();
        let response = response.clone();
        IoTaskPool::get()
            .spawn_compat(async move {
                let session = session.map(|(context, tail)| {
                    let log = tail.map_or_else(
                        || {
                            "[the log was busy when the report was made: none attached]\n"
                                .to_owned()
                        },
                        |tail| tail.text(),
                    );
                    (context, log)
                });
                let body = envelope(
                    &report,
                    &common,
                    session
                        .as_ref()
                        .map(|(context, log)| (context, log.as_str())),
                    &event_id,
                    now,
                );
                info!(
                    "sending a bug report ({} bytes, session details {}) from {}",
                    body.len(),
                    report.include_session_details,
                    source_name(report.source)
                );
                let sent = send(dsn, body).await;
                *progress.lock_ignore_poison() = match &sent {
                    Err(e) if !e.may_have_arrived() => SendState::NeverArrived,
                    _ => SendState::MayHaveArrived(Instant::now()),
                };
                let result = match sent {
                    Ok(()) => {
                        outcomes.sent.fetch_add(1, Ordering::Relaxed);
                        BugReportResult::Sent { id: event_id }
                    }
                    Err(e) => {
                        outcomes.failed.fetch_add(1, Ordering::Relaxed);
                        warn!("bug report not sent: {e}");
                        BugReportResult::Failed {
                            reason: e.to_string(),
                        }
                    }
                };
                response.send(result);
            })
            .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dsn_names_its_envelope_endpoint_and_key() {
        let dsn = Dsn::parse("https://abc123@o1.ingest.example.io/42").unwrap();
        assert_eq!(
            dsn,
            Dsn {
                envelope_url: "https://o1.ingest.example.io/api/42/envelope/".into(),
                public_key: "abc123".into(),
            }
        );
        assert_eq!(
            dsn.auth_header(),
            "Sentry sentry_version=7, sentry_key=abc123, sentry_client=dcl-bevy-explorer/1"
        );
        assert_eq!(
            Dsn::parse("https://key:secret@example.io/prefix/7/").map(|d| d.envelope_url),
            Some("https://example.io/prefix/api/7/envelope/".into())
        );
        for bad in [
            "",
            "abc@example.io/1",
            "http://abc@example.io/1",
            "ftp://abc@example.io/1",
            "https://example.io/1",
            "https://abc@example.io/project",
            "https://abc@/1",
        ] {
            assert_eq!(Dsn::parse(bad), None, "{bad}");
        }
    }

    fn report(message: &str, contact: Option<&str>) -> BugReport {
        BugReport {
            message: message.into(),
            contact: contact.map(Into::into),
            include_session_details: true,
            source: BugReportSource::System,
        }
    }

    #[test]
    fn a_report_needs_a_description_and_a_valid_email_if_any() {
        assert_eq!(
            validate(report("  fell through the floor ", Some(" "))),
            Ok(report("fell through the floor", None))
        );
        assert!(validate(report("  ", None)).is_err());
        assert!(validate(report(&"é".repeat(MESSAGE_MAX_CHARS + 1), None)).is_err());
        for email in [
            "player",
            "player@example",
            "two words@example.com",
            "a@b@c.co",
            "a@.b.co",
        ] {
            assert!(validate(report("x", Some(email))).is_err(), "{email}");
        }
        let long = format!("{}@example.com", "a".repeat(CONTACT_MAX_CHARS));
        assert!(validate(report("x", Some(&long))).is_err());
        assert!(validate(report("x", Some("player@example.com"))).is_ok());
    }

    // The answer the HUD reads (library/explorer-core/engine/generated/BugReportResult.ts).
    #[test]
    fn the_answer_is_tagged_by_status() {
        assert_eq!(
            serde_json::to_string(&BugReportResult::Sent { id: "e1".into() }).unwrap(),
            r#"{"status":"sent","id":"e1"}"#
        );
        assert_eq!(
            serde_json::to_string(&BugReportResult::Refused {
                reason: "no".into()
            })
            .unwrap(),
            r#"{"status":"refused","reason":"no"}"#
        );
    }

    // A send waits while the last one is in flight however long it takes, and for the interval
    // after one that may have delivered its envelope; a send that never reached Sentry lets the
    // next one go at once.
    #[test]
    fn a_send_waits_for_one_in_flight_or_just_delivered() {
        let mut state = BugReportState::default();
        let start = Instant::now();
        assert!(!state.must_wait(start));
        let progress = Arc::new(Mutex::new(SendState::InFlight));
        state.last_send = Some(progress.clone());
        assert!(state.must_wait(start + SEND_INTERVAL * 3));
        // ended at `start`, Sentry answering or not: the interval runs from there
        *progress.lock_ignore_poison() = SendState::MayHaveArrived(start);
        assert!(state.must_wait(start + Duration::from_secs(1)));
        assert!(!state.must_wait(start + SEND_INTERVAL));
        *progress.lock_ignore_poison() = SendState::NeverArrived;
        assert!(!state.must_wait(start + Duration::from_secs(1)));
    }

    // Only a failure before any answer counts as nothing delivered, and a megabyte of log gets
    // time to go out on a slow link.
    #[test]
    fn a_timeout_may_have_delivered_and_the_budget_grows_with_the_body() {
        assert!(!SendError::Unreached("dns".into()).may_have_arrived());
        assert!(SendError::Unanswered.may_have_arrived());
        assert!(SendError::Rejected(429).may_have_arrived());
        assert_eq!(send_timeout(0), SEND_TIMEOUT_BASE);
        assert_eq!(
            send_timeout(1024 * 1024),
            SEND_TIMEOUT_BASE + Duration::from_secs(32)
        );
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
        let session = SessionContext {
            feature_flags: Some("flag-a".into()),
            settings_changed: Default::default(),
        };
        let report = report("stuck", Some("player@example.com"));
        let now = DateTime::parse_from_rfc3339("2026-12-03T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let log = "INFO a\nWARN b\n";
        let body = envelope(&report, &common, Some((&session, log)), "e1", now);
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

        let lines = self::lines(&envelope(&report, &common, None, "e2", now));
        assert_eq!(lines.len(), 3);
        let event: Value = serde_json::from_str(&lines[2]).unwrap();
        assert!(event.get("user").is_none());
        assert!(event["contexts"].get("explorer").is_none());
        assert!(event["tags"].get("realm").is_none());
        assert_eq!(event["tags"]["logs"], "false");
        assert_eq!(event["release"], "1.2.3");
    }
}
