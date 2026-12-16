//! Best-effort creator logs. A slow collector must never hold up room handling.
//! Only the replica winning a Kubernetes write can publish its observation.

use crate::assignment::Assignment;
use crate::pods::{self, ENGINE, Pods, SUPERVISOR};
use k8s_openapi::api::core::v1::Pod;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::mpsc;

pub(crate) const RESTARTS: &str = "multiplayer.decentraland.org/logged-restarts";

pub(crate) struct Lifecycle(mpsc::Sender<Report>);

struct Report {
    claim: Option<RestartClaim>,
    payload: Value,
}

struct RestartClaim {
    name: String,
    version: String,
    counts: String,
}

impl Lifecycle {
    pub(crate) fn spawn(
        url: &str,
        token_path: std::path::PathBuf,
        pods: Pods,
    ) -> anyhow::Result<Self> {
        let url = url::Url::parse(url)?;
        anyhow::ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.host().is_some()
                && url.path() == "/v1/logs"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "expected a collector HTTP endpoint ending in /v1/logs"
        );
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let (tx, mut rx) = mpsc::channel::<Report>(128);
        tokio::spawn(async move {
            while let Some(report) = rx.recv().await {
                if let Some(claim) = report.claim {
                    // A concurrent write leaves the new snapshot for the next pass.
                    match tokio::time::timeout(
                        Duration::from_secs(3),
                        pods.claim_restarts(&claim.name, &claim.version, &claim.counts),
                    )
                    .await
                    {
                        Ok(Ok(())) => {}
                        Ok(Err(kube::Error::Api(e))) if matches!(e.code, 404 | 409) => continue,
                        _ => {
                            tracing::warn!("could not claim scene restart log");
                            continue;
                        }
                    }
                }
                let Ok(token) = tokio::fs::read_to_string(&token_path).await else {
                    tracing::warn!("could not read scene lifecycle token");
                    continue;
                };
                if token.trim().is_empty()
                    || !client
                        .post(url.clone())
                        .bearer_auth(token.trim())
                        .json(&report.payload)
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success())
                {
                    tracing::warn!("scene lifecycle export failed");
                }
            }
        });
        Ok(Self(tx))
    }

    pub(crate) fn failed(&self, pod: &Pod, reason: &str) {
        let message = if reason == "stuck" {
            "Scene pod failed to start."
        } else if pod.status.as_ref().and_then(|s| s.reason.as_deref()) == Some("Evicted") {
            "Scene pod was evicted."
        } else if [ENGINE, SUPERVISOR].iter().any(|name| {
            pods::container_status(pod, name)
                .and_then(|status| status.state.as_ref())
                .and_then(|state| state.terminated.as_ref())
                .is_some_and(|exit| exit.reason.as_deref() == Some("OOMKilled"))
        }) {
            "Scene pod failed after a memory limit was exceeded."
        } else {
            "Scene pod failed."
        };
        self.pod_event(pod, message, true);
    }

    pub(crate) fn stopped(&self, pod: &Pod, reason: &str) {
        let message = match reason {
            "superseded" => "Scene pod stopped after a redeployment.",
            "empty" => "Scene pod stopped after the room emptied.",
            "not_allowed" | "denied" => "Scene pod stopped because the realm is no longer hosted.",
            "stale_room" => "Scene pod stopped after the room changed.",
            "completed" => "Scene pod finished.",
            "misplaced" | "malformed" => return,
            _ => "Scene pod stopped by the hosting controller.",
        };
        self.pod_event(pod, message, false);
    }

    fn pod_event(&self, pod: &Pod, message: &str, error: bool) {
        if let Some(a) = pods::assignment_of(pod) {
            self.emit(&a, message, error, None);
        }
    }

    pub(crate) fn created(&self, a: &Assignment) {
        self.emit(a, "Scene pod created.", false, None);
    }

    /// Kubernetes exposes only the latest exit. A jump in counts is one summary per pod.
    pub(crate) fn restarts(&self, pod: &Pod) {
        let (Some(name), Some(version)) = (&pod.metadata.name, &pod.metadata.resource_version)
        else {
            return;
        };
        if pod.metadata.deletion_timestamp.is_some()
            || !pod
                .metadata
                .labels
                .as_ref()
                .is_some_and(crate::assignment::is_known_schema)
        {
            return;
        }
        let previous = pod
            .metadata
            .annotations
            .as_ref()
            .and_then(|a| a.get(RESTARTS))
            .and_then(|v| v.split_once(','))
            .and_then(|(a, b)| Some([a.parse::<i32>().ok()?, b.parse::<i32>().ok()?]))
            .unwrap_or_default();
        // A supervisor can restart before Kubernetes reports the engine.
        let [engine, supervisor] =
            [ENGINE, SUPERVISOR].map(|c| pods::container_status(pod, c).map(|s| s.restart_count));
        let engine = engine.unwrap_or(previous[0]);
        let supervisor = supervisor.unwrap_or(previous[1]);
        if engine <= previous[0] && supervisor <= previous[1] {
            return;
        }
        let Some(a) = pods::assignment_of(pod) else {
            return;
        };
        let mut lines = Vec::new();
        for (name, count, old) in [
            (ENGINE, engine, previous[0]),
            (SUPERVISOR, supervisor, previous[1]),
        ] {
            if count > old {
                let why = pods::container_status(pod, name)
                    .and_then(|s| s.last_state.as_ref())
                    .and_then(|s| s.terminated.as_ref())
                    .map_or("unknown cause", |exit| {
                        if exit.reason.as_deref() == Some("OOMKilled") {
                            "memory limit exceeded (OOMKilled)"
                        } else if exit.exit_code == 0 {
                            "normal exit"
                        } else {
                            "unexpected exit (crash or termination)"
                        }
                    });
                lines.push(format!(
                    "{name} restarted (total {count}, last cause: {why})."
                ));
            }
        }
        self.emit(
            &a,
            &lines.join(" "),
            true,
            Some(RestartClaim {
                name: name.clone(),
                version: version.clone(),
                counts: format!("{engine},{supervisor}"),
            }),
        );
    }

    fn emit(&self, a: &Assignment, message: &str, error: bool, claim: Option<RestartClaim>) {
        let attr = |key: &str, value: &str| json!({"key":key,"value":{"stringValue":value}});
        let (severity, level) = if error { ("ERROR", 17) } else { ("INFO", 9) };
        let payload = json!({"resourceLogs":[{
            "resource":{"attributes":[attr("service.name","catalyst-multiplayer"),attr("service.instance.id",&a.execution_id)]},
            "scopeLogs":[{"scope":{"name":"catalyst-multiplayer"},"logRecords":[{
                "timeUnixNano":chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default().to_string(),
                "severityText":severity,"severityNumber":level,
                "body":{"stringValue":format!("[scene controller] {message}")},
                "attributes":[
                    attr("dcl.scene.key",&a.scene_key()),attr("dcl.scene.entity_id",&a.entity_hash),
                    attr("dcl.execution.id",&a.execution_id),attr("dcl.realm",&a.realm),
                    attr("dcl.scene.base_parcel",&a.base_parcel.to_string()),
                    attr("dcl.log.source","engine"),attr("dcl.event.id",&uuid::Uuid::new_v4().to_string()),
                    attr("dcl.event.seq","0")
                ]
            }]}]
        }]});
        if self.0.try_send(Report { claim, payload }).is_err() {
            tracing::warn!("scene lifecycle export queue unavailable");
        }
    }
}
