//! Best-effort creator logs. A slow collector must never hold up room handling.
//! Only the replica winning a Kubernetes write can publish its observation.

use crate::assignment::{ANNOTATION_LOGGED_RESTARTS, Assignment};
use crate::pods::{self, ENGINE, Pods, SUPERVISOR};
use k8s_openapi::api::core::v1::Pod;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::time::Duration;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

const CAPACITY: usize = 128;
const TOKEN_BACKOFF: Duration = Duration::from_secs(10);
const CLAIM_TIMEOUT: Duration = Duration::from_secs(3);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(1);
const CLAIM_BACKOFF: Duration = Duration::from_secs(60);

pub(crate) struct Lifecycle {
    tx: mpsc::Sender<Report>,
    // A queued claim holds its slot until completed. Failed claims retain it until retry.
    claims: Arc<Mutex<HashMap<String, Option<Instant>>>>,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
    drained: Arc<tokio::sync::Notify>,
}

struct Report {
    claim: Option<RestartClaim>,
    payload: Value,
}

struct RestartClaim {
    uid: String,
    name: String,
    version: String,
    counts: String,
}

impl RestartClaim {
    fn owns_marker(&self, pod: &Pod, manager: &str) -> bool {
        let metadata = &pod.metadata;
        metadata.uid.as_ref() == Some(&self.uid)
            && metadata
                .annotations
                .as_ref()
                .and_then(|a| a.get(ANNOTATION_LOGGED_RESTARTS))
                == Some(&self.counts)
            && metadata.managed_fields.iter().flatten().any(|entry| {
                entry.manager.as_deref() == Some(manager)
                    && entry.fields_v1.as_ref().is_some_and(|fields| {
                        fields.0["f:metadata"]["f:annotations"]
                            .get(format!("f:{ANNOTATION_LOGGED_RESTARTS}"))
                            .is_some()
                    })
            })
    }
}

// Prepare the request before claiming a restart. Token projection can be temporarily
// unavailable during rotation. The collector verifies the signature and audience.
async fn prepare_request(
    client: &reqwest::Client,
    url: &url::Url,
    path: &std::path::Path,
    payload: &Value,
) -> Option<reqwest::Request> {
    let token = tokio::fs::read_to_string(path).await.ok()?;
    let token = token.trim();
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    client
        .post(url.clone())
        .bearer_auth(token)
        .json(payload)
        .build()
        .ok()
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
        let (tx, mut rx) = mpsc::channel::<Report>(CAPACITY);
        let (shutdown, mut stop) = oneshot::channel();
        let logs = Self {
            tx,
            claims: Arc::default(),
            shutdown: Mutex::new(Some(shutdown)),
            drained: Arc::default(),
        };
        let claims = logs.claims.clone();
        let drained = logs.drained.clone();
        tokio::spawn(async move {
            loop {
                let report = tokio::select! {
                    _ = &mut stop, if !rx.is_closed() => { rx.close(); continue; }
                    report = rx.recv() => match report { Some(r) => r, None => break },
                };
                let Some(request) =
                    prepare_request(&client, &url, &token_path, &report.payload).await
                else {
                    if let Some(claim) = report.claim {
                        claims
                            .lock()
                            .insert(claim.name, Some(Instant::now() + TOKEN_BACKOFF));
                    }
                    tracing::warn!("could not prepare authenticated scene lifecycle request");
                    continue;
                };
                if let Some(claim) = report.claim {
                    // A concurrent write leaves the new snapshot for the next pass.
                    let manager = format!("restart-log-{}", uuid::Uuid::new_v4());
                    let mut result = tokio::time::timeout(
                        CLAIM_TIMEOUT,
                        pods.claim_restarts(&claim.name, &claim.version, &claim.counts, &manager),
                    )
                    .await;
                    // A timed-out PATCH may have committed. The counts alone cannot
                    // distinguish this write from another replica's identical claim.
                    let ambiguous = match &result {
                        Ok(Ok(())) => false,
                        Ok(Err(kube::Error::Api(e))) => e.code >= 500,
                        _ => true,
                    };
                    if ambiguous
                        && let Ok(Ok(Some(pod))) =
                            tokio::time::timeout(VERIFY_TIMEOUT, pods.get(&claim.name)).await
                        && claim.owns_marker(&pod, &manager)
                    {
                        result = Ok(Ok(()));
                    } else if ambiguous {
                        crate::metrics::unconfirmed_restart_claim();
                    }
                    match result {
                        Ok(Ok(())) => {
                            claims.lock().remove(&claim.name);
                        }
                        Ok(Err(kube::Error::Api(e))) if matches!(e.code, 404 | 409) => {
                            claims.lock().remove(&claim.name);
                            continue;
                        }
                        result => {
                            let status = match result {
                                Ok(Err(kube::Error::Api(e))) => Some(e.code),
                                _ => None,
                            };
                            tracing::warn!(?status, pod = %claim.name, "could not claim scene restart log");
                            claims
                                .lock()
                                .insert(claim.name, Some(Instant::now() + CLAIM_BACKOFF));
                            continue;
                        }
                    }
                }
                if !client
                    .execute(request)
                    .await
                    .is_ok_and(|r| r.status().is_success())
                {
                    tracing::warn!("scene lifecycle export failed");
                }
            }
            drained.notify_one();
        });
        Ok(logs)
    }

    pub(crate) async fn drain(&self) {
        let stop = self.shutdown.lock().take();
        if let Some(stop) = stop {
            let _ = stop.send(());
            self.drained.notified().await;
        }
    }

    pub(crate) fn failed(&self, pod: &Pod, reason: &str) {
        let message = if reason == "stuck" {
            "Scene pod failed to start."
        } else if pod.status.as_ref().and_then(|s| s.reason.as_deref()) == Some("Evicted") {
            "Scene pod was evicted."
        } else if [ENGINE, SUPERVISOR].iter().any(|name| {
            pods::container_status(pod, name).is_some_and(|status| {
                [status.state.as_ref(), status.last_state.as_ref()]
                    .into_iter()
                    .flatten()
                    .filter_map(|state| state.terminated.as_ref())
                    .any(|exit| exit.reason.as_deref() == Some("OOMKilled"))
            })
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
        let (Some(name), Some(version), Some(uid)) = (
            &pod.metadata.name,
            &pod.metadata.resource_version,
            &pod.metadata.uid,
        ) else {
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
            .and_then(|a| a.get(ANNOTATION_LOGGED_RESTARTS))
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
        let mut error = false;
        for (name, count, old) in [
            (ENGINE, engine, previous[0]),
            (SUPERVISOR, supervisor, previous[1]),
        ] {
            if count > old {
                let exit = pods::container_status(pod, name)
                    .and_then(|s| s.last_state.as_ref())
                    .and_then(|s| s.terminated.as_ref());
                error |= exit
                    .is_none_or(|e| e.exit_code != 0 || e.reason.as_deref() == Some("OOMKilled"));
                let why = exit.map_or("unknown cause", |exit| {
                    if exit.reason.as_deref() == Some("OOMKilled") {
                        "memory limit exceeded (OOMKilled)"
                    } else if name == SUPERVISOR && exit.exit_code == pods::EXIT_BROKEN {
                        "runtime reported a broken scene (scene-broken)"
                    } else if exit.exit_code == 0 {
                        "normal exit"
                    } else {
                        "unexpected exit (crash or termination)"
                    }
                });
                lines.push(format!(
                    "{name} restarted (total {count} since pod start, last cause: {why})."
                ));
            }
        }
        self.emit(
            &a,
            &lines.join(" "),
            error,
            Some(RestartClaim {
                uid: uid.clone(),
                name: name.clone(),
                version: version.clone(),
                counts: format!("{engine},{supervisor}"),
            }),
        );
    }

    fn reserve_restart(&self, name: &str) -> bool {
        let mut claims = self.claims.lock();
        let now = Instant::now();
        claims.retain(|_, retry| retry.is_none_or(|at| at > now));
        // Leave half the queue for starts, stops and failures during admission outages.
        if self.tx.capacity() <= CAPACITY / 2
            || claims.len() >= CAPACITY
            || claims.contains_key(name)
        {
            return false;
        }
        claims.insert(name.to_owned(), None);
        true
    }

    fn emit(&self, a: &Assignment, message: &str, error: bool, claim: Option<RestartClaim>) {
        if claim
            .as_ref()
            .is_some_and(|c| !self.reserve_restart(&c.name))
        {
            return;
        }
        let attr = |key: &str, value: &str| json!({"key":key,"value":{"stringValue":value}});
        let (severity, level) = if error { ("ERROR", 17) } else { ("INFO", 9) };
        let payload = json!({"resourceLogs":[{
            "resource":{"attributes":[attr("service.name","catalyst-multiplayer"),attr("service.instance.id",&a.pod_name())]},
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
        if let Err(e) = self.tx.try_send(Report { claim, payload }) {
            if let Some(c) = e.into_inner().claim {
                self.claims.lock().remove(&c.name);
            }
            tracing::warn!("scene lifecycle export queue unavailable");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{Method, Request};
    use axum::response::IntoResponse;
    use std::convert::Infallible;

    fn queue_restart(logs: &Lifecycle) -> anyhow::Result<()> {
        assert!(logs.reserve_restart("scene-a"));
        logs.tx
            .try_send(Report {
                claim: Some(RestartClaim {
                    uid: "a".into(),
                    name: "scene-a".into(),
                    version: "1".into(),
                    counts: "1,0".into(),
                }),
                payload: Value::Null,
            })
            .map_err(|_| anyhow::anyhow!("test queue unavailable"))?;
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn missing_token_blocks_only_that_restart_for_ten_seconds() -> anyhow::Result<()> {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let config = kube::Config::new("http://127.0.0.1:1".parse()?);
        let pods = Pods::new(kube::Client::try_from(config)?, "scenes");
        let logs = Lifecycle::spawn(
            "http://127.0.0.1:1/v1/logs",
            std::path::PathBuf::new(),
            pods,
        )?;
        queue_restart(&logs)?;
        // Join the worker so the token read has completed before advancing the clock.
        logs.drain().await;
        tokio::time::advance(Duration::from_secs(9)).await;
        assert!(!logs.reserve_restart("scene-a"));
        assert!(logs.reserve_restart("scene-b"));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(logs.reserve_restart("scene-a"));
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn unconfirmed_claim_skips_export_and_backs_off_for_a_minute() -> anyhow::Result<()> {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        for stall_get in [false, true] {
            let (tx, mut calls) = mpsc::unbounded_channel();
            let service = tower::service_fn(move |request: Request<_>| {
                let _ = tx.send((request.method().clone(), Instant::now()));
                async move {
                    if request.method() == Method::PATCH || stall_get {
                        std::future::pending::<()>().await;
                    }
                    // The original pod, without the marker: the PATCH never committed.
                    let pod = json!({
                        "apiVersion": "v1", "kind": "Pod",
                        "metadata": {"uid": "a", "name": "scene-a"}
                    });
                    Ok::<_, Infallible>(axum::Json(pod).into_response())
                }
            });
            let pods = Pods::new(kube::Client::new(service, "scenes"), "scenes");
            let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
            listener.set_nonblocking(true)?;
            let url = format!("http://{}/v1/logs", listener.local_addr()?);
            let token = std::env::temp_dir().join(format!("restart-{}", uuid::Uuid::new_v4()));
            std::fs::write(&token, "test-token")?;
            let logs = Lifecycle::spawn(&url, token.clone(), pods)?;
            queue_restart(&logs)?;
            logs.drain().await;
            std::fs::remove_file(token)?;
            let (method, patch_at) = calls.try_recv()?;
            assert_eq!(method, Method::PATCH);
            let (method, get_at) = calls.try_recv()?;
            assert_eq!(method, Method::GET);
            assert_eq!(get_at - patch_at, Duration::from_secs(3));
            assert_eq!(get_at.elapsed(), Duration::from_secs(u64::from(stall_get)));
            assert!(calls.try_recv().is_err());
            assert!(
                matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
            );
            tokio::time::advance(Duration::from_secs(59)).await;
            assert!(!logs.reserve_restart("scene-a"));
            tokio::time::advance(Duration::from_secs(1)).await;
            assert!(logs.reserve_restart("scene-a"));
        }
        Ok(())
    }
}
