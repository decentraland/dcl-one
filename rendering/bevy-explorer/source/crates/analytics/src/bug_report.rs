//! `/bug_report <base64>`: a player's bug report, sent to Sentry User Feedback with the session's
//! context and, when the player allows it, the newest lines of its log ([`crate::log_tail`]).
//! The payload is one base64 token (the console splits on whitespace) of a JSON
//! `{ message, contact?, includeLogs, source }`. The reply is `{"eventId"}` once Sentry accepted the
//! report, or a refusal naming why it was not sent.

use base64::Engine;
use bevy::{prelude::*, tasks::IoTaskPool};
use bevy_console::ConsoleCommand;
use chrono::{DateTime, Utc};
use common::{
    feature_flags::{FeatureFlags, FlagsSource},
    util::{reqwest_client, TaskCompat},
};
use console::{
    reply::refusal, AddDebugSection, DebugSection, DoAddConsoleCommand, PendingConsoleResponses,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};
use system_bridge::settings::Settings;
use uuid::Uuid;

use crate::{
    data_definition::{SegmentEventCommonExplorerFields, UNAUTHENTICATED},
    log_tail::{log_tail, log_tail_len},
    segment_system::SegmentConfig,
    settings_snapshot::snapshot,
};

/// The Sentry project bug reports go to, as its client key (DSN). Unset or empty, the command
/// refuses and the HUD offers the help page instead.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");

/// Sentry's own limit on a feedback message.
pub const MESSAGE_MAX_CHARS: usize = 4096;

const SEND_TIMEOUT: Duration = Duration::from_secs(20);

pub struct BugReportPlugin;

impl Plugin for BugReportPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<BugReportOutcomes>()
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

/// The session's reports by outcome, shared with the replies that settle them.
#[derive(Resource, Default, Clone)]
struct BugReportOutcomes(Arc<Outcomes>);

#[derive(Default)]
struct Outcomes {
    sent: AtomicU32,
    failed: AtomicU32,
}

/// The bug report destination, the log held for a report and this session's outcomes
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_bug_report")]
struct BugReportDebug;

fn bug_report_debug(mut cmd: ConsoleCommand<BugReportDebug>, outcomes: Res<BugReportOutcomes>) {
    let Some(Ok(_)) = cmd.take() else { return };
    let destination = Dsn::configured().map_or_else(
        || "none (BEVY_SENTRY_DSN unset)".to_owned(),
        |dsn| dsn.envelope_url,
    );
    cmd.reply_ok(
        json!({
            "destination": destination,
            "logBytes": log_tail_len(),
            "sent": outcomes.0.sent.load(Ordering::Relaxed),
            "failed": outcomes.0.failed.load(Ordering::Relaxed),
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

#[derive(Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Report {
    message: String,
    #[serde(default)]
    contact: Option<String>,
    include_logs: bool,
    /// The HUD entry the report was opened from.
    source: String,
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

fn decode(payload: &str) -> Result<Report, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("not base64: {e}"))?;
    let mut report: Report =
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
    Ok(report)
}

/// What the report says about the session besides the player's own words.
struct SessionContext<'a> {
    common: &'a SegmentEventCommonExplorerFields,
    feature_flags: Option<String>,
    settings_changed: serde_json::Map<String, Value>,
}

/// The Sentry envelope: a feedback item, and the log as its attachment when there is one.
fn envelope(
    report: &Report,
    session: &SessionContext,
    log: Option<&str>,
    event_id: &str,
    now: DateTime<Utc>,
) -> Vec<u8> {
    let common = session.common;
    let mut feedback = json!({
        "message": report.message,
        "source": report.source,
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
            "realm": common.realm,
            "source": report.source,
            "guest": common.dcl_is_guest.to_string(),
            "logs": log.is_some().to_string(),
        },
        "contexts": {
            "feedback": feedback,
            "explorer": {
                "session_id": common.session_id,
                "realm": common.realm,
                "position": common.position,
                "is_local_scene": common.is_local_scene,
                "feature_flags": session.feature_flags,
                "settings_changed": session.settings_changed,
            },
        },
    });
    if common.dcl_eth_address != UNAUTHENTICATED {
        item["user"] = json!({ "id": common.dcl_eth_address });
    }
    let item = item.to_string();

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

fn bug_report_cmd(
    mut input: ConsoleCommand<BugReportCommand>,
    config: Res<SegmentConfig>,
    flags: Res<FeatureFlags>,
    settings: Res<Settings>,
    outcomes: Res<BugReportOutcomes>,
    mut responses: ResMut<PendingConsoleResponses>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let report = match decode(&command.payload) {
        Ok(report) => report,
        Err(e) => {
            input.reply_failed(refusal(e, None));
            return;
        }
    };
    let Some(dsn) = Dsn::configured() else {
        input.reply_failed(refusal(
            "this build has no bug report destination",
            Some(json!({ "setting": "BEVY_SENTRY_DSN" })),
        ));
        return;
    };
    let session = SessionContext {
        common: config.common(),
        feature_flags: (flags.source() != FlagsSource::Pending).then(|| flags.report()),
        settings_changed: snapshot(&settings),
    };
    let log = report.include_logs.then(log_tail);
    let event_id = Uuid::new_v4().simple().to_string();
    let body = envelope(&report, &session, log.as_deref(), &event_id, Utc::now());
    info!(
        "sending a bug report ({} bytes, logs {}) from {}",
        body.len(),
        report.include_logs,
        report.source
    );

    let outcomes = outcomes.0.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    IoTaskPool::get()
        .spawn_compat(async move {
            let result = send(dsn, body).await;
            let _ = tx.send(result);
        })
        .detach();
    responses.push_oneshot(
        rx,
        move |result| match result {
            Ok(()) => {
                outcomes.sent.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "eventId": event_id }).to_string())
            }
            Err(e) => {
                outcomes.failed.fetch_add(1, Ordering::Relaxed);
                warn!("bug report not sent: {e}");
                Err(refusal(e, None))
            }
        },
        input.take_responder(),
    );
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
    fn a_report_needs_a_description_within_sentrys_limit() {
        let report = decode(&encoded(
            r#"{"message":"  fell through the floor ","contact":" ","includeLogs":true,"source":"system"}"#,
        ))
        .unwrap();
        assert_eq!(
            report,
            Report {
                message: "fell through the floor".into(),
                contact: None,
                include_logs: true,
                source: "system".into(),
            }
        );
        assert!(decode(&encoded(
            r#"{"message":"  ","includeLogs":false,"source":"system"}"#
        ))
        .is_err());
        let long = "é".repeat(MESSAGE_MAX_CHARS + 1);
        assert!(decode(&encoded(&format!(
            r#"{{"message":"{long}","includeLogs":false,"source":"system"}}"#
        )))
        .is_err());
        assert!(decode("not base64!").is_err());
    }

    fn lines(envelope: &[u8]) -> Vec<String> {
        String::from_utf8(envelope.to_vec())
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    // The envelope Sentry ingests: its header, the feedback event with the session's context and
    // the player's words, and the log as an attachment whose declared length is its bytes.
    #[test]
    fn the_envelope_carries_the_feedback_and_the_log() {
        let mut common = SegmentEventCommonExplorerFields::new("s-1".into(), "1.2.3".into(), None);
        common.dcl_eth_address = "0xabc".into();
        common.realm = "main".into();
        let session = SessionContext {
            common: &common,
            feature_flags: Some("flag-a".into()),
            settings_changed: Default::default(),
        };
        let report = Report {
            message: "stuck".into(),
            contact: Some("player@example.com".into()),
            include_logs: true,
            source: "system".into(),
        };
        let now = DateTime::parse_from_rfc3339("2026-12-03T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let log = "INFO a\nWARN b\n";
        let body = envelope(&report, &session, Some(log), "e1", now);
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

        // no log, no attachment; no sign-in, no user
        common.dcl_eth_address = UNAUTHENTICATED.into();
        let session = SessionContext {
            common: &common,
            feature_flags: None,
            settings_changed: Default::default(),
        };
        let lines = self::lines(&envelope(&report, &session, None, "e2", now));
        assert_eq!(lines.len(), 3);
        let event: Value = serde_json::from_str(&lines[2]).unwrap();
        assert!(event.get("user").is_none());
        assert_eq!(event["tags"]["logs"], "false");
    }
}
