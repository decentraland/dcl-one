//! A player's bug report (`SystemApi::SendBugReport`), sent to Sentry User Feedback; the answer is
//! a [`BugReportResult`]. The player's words, the build and where the form was opened always go;
//! the session's details (wallet, realm, position, flags, settings) and the newest lines of its
//! log ([`crate::log_tail`]) go only when the player leaves the box ticked.

use bevy::{prelude::*, tasks::IoTaskPool};
use bevy_console::ConsoleCommand;
use chrono::{DateTime, Utc};
use common::{
    feature_flags::{FeatureFlags, FlagsSource},
    util::{reqwest_client, TaskCompat},
};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicU32, AtomicU8, Ordering},
        Arc,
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
/// After a send that reached Sentry, whatever it answered, the time before the next one goes, so a
/// HUD stuck in a loop cannot post megabyte envelopes. A send that never reached it does not count.
const SEND_INTERVAL: Duration = Duration::from_secs(10);

const SEND_TIMEOUT: Duration = Duration::from_secs(20);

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

/// The session's sends: when the last one started and where it got to, and how they ended.
#[derive(Resource, Default)]
struct BugReportState {
    last_send: Option<(Duration, Arc<SendProgress>)>,
    outcomes: Arc<Outcomes>,
}

/// Where one send got to: [`IN_FLIGHT`], [`REACHED`] (Sentry answered, whatever it said) or
/// [`UNREACHED`] (nothing was delivered).
#[derive(Default)]
struct SendProgress(AtomicU8);

const IN_FLIGHT: u8 = 0;
const REACHED: u8 = 1;
const UNREACHED: u8 = 2;

#[derive(Default)]
struct Outcomes {
    sent: AtomicU32,
    failed: AtomicU32,
}

impl BugReportState {
    /// Whether a send at `now` must wait: the last one started under [`SEND_INTERVAL`] ago and is
    /// in flight or reached Sentry.
    fn must_wait(&self, now: Duration) -> bool {
        self.last_send.as_ref().is_some_and(|(at, progress)| {
            now.saturating_sub(*at) < SEND_INTERVAL
                && progress.0.load(Ordering::Relaxed) != UNREACHED
        })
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

/// Posts the envelope, marking `progress` once Sentry answers or the post fails before it does.
async fn send(dsn: Dsn, body: Vec<u8>, progress: &SendProgress) -> Result<(), String> {
    let response = reqwest_client()
        .post(&dsn.envelope_url)
        .header("X-Sentry-Auth", dsn.auth_header())
        .body(body)
        .timeout(SEND_TIMEOUT)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(e) => {
            progress.0.store(UNREACHED, Ordering::Relaxed);
            return Err(format!("Sentry could not be reached: {}", e.without_url()));
        }
    };
    progress.0.store(REACHED, Ordering::Relaxed);
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        Err(format!("Sentry answered {status}"))
    }
}

fn send_bug_reports(
    mut events: EventReader<SystemApi>,
    config: Res<SegmentConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
    time: Res<Time<Real>>,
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
        let now = time.elapsed();
        if state.must_wait(now) {
            response.send(BugReportResult::Failed {
                reason: "a report was sent moments ago; try again in a few seconds".to_owned(),
            });
            continue;
        }
        let progress = Arc::new(SendProgress::default());
        state.last_send = Some((now, progress.clone()));

        // nothing about the session is read without the player's consent
        let session = report.include_session_details.then(|| {
            let context = SessionContext {
                feature_flags: (flags.source() != FlagsSource::Pending).then(|| flags.report()),
                settings_changed: snapshot(&settings),
            };
            (context, log_tail())
        });
        let event_id = Uuid::new_v4().simple().to_string();
        let body = envelope(
            &report,
            config.common(),
            session
                .as_ref()
                .map(|(context, log)| (context, log.as_str())),
            &event_id,
            Utc::now(),
        );
        info!(
            "sending a bug report ({} bytes, session details {}) from {}",
            body.len(),
            report.include_session_details,
            source_name(report.source)
        );

        let outcomes = state.outcomes.clone();
        let response = response.clone();
        IoTaskPool::get()
            .spawn_compat(async move {
                let result = match send(dsn, body, &progress).await {
                    Ok(()) => {
                        outcomes.sent.fetch_add(1, Ordering::Relaxed);
                        BugReportResult::Sent { id: event_id }
                    }
                    Err(reason) => {
                        outcomes.failed.fetch_add(1, Ordering::Relaxed);
                        warn!("bug report not sent: {reason}");
                        BugReportResult::Failed { reason }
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

    // A send waits for the last one, within the interval, while it is in flight or once it reached
    // Sentry; a send that never reached it lets the next one go at once.
    #[test]
    fn only_a_send_that_reached_sentry_holds_the_next_one() {
        let mut state = BugReportState::default();
        let at = Duration::from_secs(100);
        let soon = at + Duration::from_secs(1);
        assert!(!state.must_wait(at));
        let progress = Arc::new(SendProgress::default());
        state.last_send = Some((at, progress.clone()));
        // in flight
        assert!(state.must_wait(soon));
        assert!(!state.must_wait(at + SEND_INTERVAL));
        // Sentry answered, even with a refusal: the upload happened
        progress.0.store(REACHED, Ordering::Relaxed);
        assert!(state.must_wait(soon));
        // nothing was delivered
        progress.0.store(UNREACHED, Ordering::Relaxed);
        assert!(!state.must_wait(soon));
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
        let mut common = SegmentEventCommonExplorerFields::new("s-1".into(), "1.2.3".into(), None);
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
        assert_eq!(&lines[4..], ["INFO a", "WARN b"]);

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
