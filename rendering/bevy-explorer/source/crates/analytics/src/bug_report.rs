//! `/bug_report <base64>`: a player's bug report, sent to Sentry User Feedback. The payload is one
//! base64 token (the console splits on whitespace) of a [`BugReport`]; the reply is always a
//! [`BugReportResult`]. Both are generated into the HUD's bindings, so the form and the engine
//! share one definition. The player's words, the build and where the form was opened always go;
//! the session's details (wallet, realm, position, flags, settings) and the newest lines of its
//! log ([`crate::log_tail`]) go only when the player leaves the box ticked.

use base64::Engine;
use bevy::{prelude::*, tasks::IoTaskPool};
use bevy_console::ConsoleCommand;
use chrono::{DateTime, Utc};
use common::{
    feature_flags::{FeatureFlags, FlagsSource},
    util::{reqwest_client, TaskCompat},
};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand, PendingConsoleResponses};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};
use system_bridge::{settings::Settings, BugReport, BugReportResult, BugReportSource};
use uuid::Uuid;

use crate::{
    data_definition::{SegmentEventCommonExplorerFields, UNAUTHENTICATED},
    log_tail::{log_tail, log_tail_len},
    segment_system::SegmentConfig,
    settings_snapshot::snapshot,
};

/// The Sentry project bug reports go to, as its client key (DSN). Unset or empty, every report
/// is refused and the HUD offers the help page instead.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");

/// Sentry's own limit on a feedback message.
const MESSAGE_MAX_CHARS: usize = 4096;
/// The longest email address there is.
const CONTACT_MAX_CHARS: usize = 254;
/// The shortest time between two sends, so a HUD stuck in a loop cannot post megabyte envelopes.
const SEND_INTERVAL: Duration = Duration::from_secs(10);

const SEND_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) struct BugReportPlugin;

impl Plugin for BugReportPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<BugReportState>()
            .add_console_command::<BugReportCommand, _>(bug_report_cmd)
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

/// The session's sends: when the last one started, and how they ended.
#[derive(Resource, Default)]
struct BugReportState {
    last_send: Option<Duration>,
    outcomes: Arc<Outcomes>,
}

#[derive(Default)]
struct Outcomes {
    sent: AtomicU32,
    failed: AtomicU32,
}

/// The bug report destination, the log held for a report and this session's outcomes
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_bug_report")]
struct BugReportDebug;

fn bug_report_debug(mut cmd: ConsoleCommand<BugReportDebug>, state: Res<BugReportState>) {
    let Some(Ok(_)) = cmd.take() else { return };
    let destination = Dsn::configured().map_or_else(
        || "none (BEVY_SENTRY_DSN unset)".to_owned(),
        |dsn| dsn.envelope_url,
    );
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

/// Send a bug report to Sentry: base64 of a JSON `{message, contact?, includeLogs, source}`
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/bug_report")]
struct BugReportCommand {
    payload: String,
}

/// Where a DSN sends envelopes, and the key that authorizes them.
#[derive(Debug, PartialEq)]
struct Dsn {
    envelope_url: String,
    public_key: String,
}

impl Dsn {
    /// `{scheme}://{public_key}@{host}[/{path}]/{project_id}`.
    fn parse(dsn: &str) -> Option<Self> {
        let (scheme, rest) = dsn.trim().split_once("://")?;
        if scheme != "https" && scheme != "http" {
            return None;
        }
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
            envelope_url: format!("{scheme}://{host_and_path}/api/{project_id}/envelope/"),
            public_key: public_key.to_owned(),
        })
    }

    fn configured() -> Option<Self> {
        DSN.filter(|dsn| !dsn.trim().is_empty())
            .and_then(Self::parse)
    }
}

/// The report the payload holds, trimmed, or why it cannot be sent as it is.
fn decode(payload: &str) -> Result<BugReport, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("not base64: {e}"))?;
    let mut report: BugReport =
        serde_json::from_slice(&bytes).map_err(|e| format!("not a bug report: {e}"))?;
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
    if report
        .contact
        .as_ref()
        .is_some_and(|c| c.chars().count() > CONTACT_MAX_CHARS)
    {
        return Err(format!(
            "the email is longer than {CONTACT_MAX_CHARS} characters"
        ));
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
struct SessionContext<'a> {
    common: &'a SegmentEventCommonExplorerFields,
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

async fn send(dsn: Dsn, body: Vec<u8>) -> Result<(), String> {
    let response = reqwest_client()
        .post(&dsn.envelope_url)
        .query(&[
            ("sentry_key", dsn.public_key.as_str()),
            ("sentry_version", "7"),
            ("sentry_client", "dcl-bevy-explorer/1"),
        ])
        .body(body)
        .timeout(SEND_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Sentry could not be reached: {e}"))?;
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        Err(format!("Sentry answered {status}"))
    }
}

/// The reply's text: the result as JSON, which a plain enum of strings always serializes to.
fn reply(result: &BugReportResult) -> String {
    serde_json::to_string(result).unwrap_or_default()
}

fn bug_report_cmd(
    mut input: ConsoleCommand<BugReportCommand>,
    config: Res<SegmentConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
    time: Res<Time<Real>>,
    mut state: ResMut<BugReportState>,
    mut responses: ResMut<PendingConsoleResponses>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let report = match decode(&command.payload) {
        Ok(report) => report,
        Err(reason) => {
            input.reply_ok(reply(&BugReportResult::Refused { reason }));
            return;
        }
    };
    let Some(dsn) = Dsn::configured() else {
        input.reply_ok(reply(&BugReportResult::Refused {
            reason: "this build has no bug report destination (BEVY_SENTRY_DSN)".to_owned(),
        }));
        return;
    };
    let now = time.elapsed();
    if state
        .last_send
        .is_some_and(|last| now.saturating_sub(last) < SEND_INTERVAL)
    {
        input.reply_ok(reply(&BugReportResult::Failed {
            reason: "a report was sent moments ago; try again in a few seconds".to_owned(),
        }));
        return;
    }
    state.last_send = Some(now);

    let common = config.common();
    let session = SessionContext {
        common,
        feature_flags: (flags.source() != FlagsSource::Pending).then(|| flags.report()),
        settings_changed: snapshot(&settings),
    };
    let log = report.include_logs.then(log_tail);
    let event_id = Uuid::new_v4().simple().to_string();
    let body = envelope(
        &report,
        common,
        log.as_deref().map(|log| (&session, log)),
        &event_id,
        Utc::now(),
    );
    info!(
        "sending a bug report ({} bytes, session details {}) from {}",
        body.len(),
        report.include_logs,
        source_name(report.source)
    );

    // the task counts its own outcome, so a send whose reply is never collected still counts
    let outcomes = state.outcomes.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    IoTaskPool::get()
        .spawn_compat(async move {
            let result = match send(dsn, body).await {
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
            let _ = tx.send(result);
        })
        .detach();
    responses.push_oneshot(rx, |result| Ok(reply(&result)), input.take_responder());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dsn_names_its_envelope_endpoint_and_key() {
        assert_eq!(
            Dsn::parse("https://abc123@o1.ingest.example.io/42"),
            Some(Dsn {
                envelope_url: "https://o1.ingest.example.io/api/42/envelope/".into(),
                public_key: "abc123".into(),
            })
        );
        assert_eq!(
            Dsn::parse("https://key:secret@example.io/prefix/7/").map(|d| d.envelope_url),
            Some("https://example.io/prefix/api/7/envelope/".into())
        );
        for bad in [
            "",
            "abc@example.io/1",
            "ftp://abc@example.io/1",
            "https://example.io/1",
            "https://abc@example.io/project",
            "https://abc@/1",
        ] {
            assert_eq!(Dsn::parse(bad), None, "{bad}");
        }
    }

    fn encoded(json: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(json)
    }

    #[test]
    fn a_report_needs_a_description_and_fields_within_their_limits() {
        let report = decode(&encoded(
            r#"{"message":"  fell through the floor ","contact":" ","includeLogs":true,"source":"system"}"#,
        ))
        .unwrap();
        assert_eq!(
            report,
            BugReport {
                message: "fell through the floor".into(),
                contact: None,
                include_logs: true,
                source: BugReportSource::System,
            }
        );
        let refused = |json: String| decode(&encoded(&json)).is_err();
        assert!(refused(
            r#"{"message":"  ","includeLogs":false,"source":"system"}"#.into()
        ));
        let long = "é".repeat(MESSAGE_MAX_CHARS + 1);
        assert!(refused(format!(
            r#"{{"message":"{long}","includeLogs":false,"source":"system"}}"#
        )));
        let contact = format!("{}@example.com", "a".repeat(CONTACT_MAX_CHARS));
        assert!(refused(format!(
            r#"{{"message":"x","contact":"{contact}","includeLogs":false,"source":"system"}}"#
        )));
        assert!(refused(
            r#"{"message":"x","includeLogs":false,"source":"elsewhere"}"#.into()
        ));
        assert!(decode("not base64!").is_err());
    }

    // The reply the HUD reads (library/explorer-core/engine/generated/BugReportResult.ts).
    #[test]
    fn the_reply_is_tagged_by_status() {
        assert_eq!(
            reply(&BugReportResult::Sent { id: "e1".into() }),
            r#"{"status":"sent","id":"e1"}"#
        );
        assert_eq!(
            reply(&BugReportResult::Refused {
                reason: "no".into()
            }),
            r#"{"status":"refused","reason":"no"}"#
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
        let mut common = SegmentEventCommonExplorerFields::new("s-1".into(), "1.2.3".into(), None);
        common.dcl_eth_address = "0xabc".into();
        common.realm = "main".into();
        let session = SessionContext {
            common: &common,
            feature_flags: Some("flag-a".into()),
            settings_changed: Default::default(),
        };
        let report = BugReport {
            message: "stuck".into(),
            contact: Some("player@example.com".into()),
            include_logs: true,
            source: BugReportSource::System,
        };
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
