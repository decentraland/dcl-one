//! Creator Hub's custom server for delegated LAND deployments. Only the
//! separate linker process loads a wallet. Catalyst owns all staged bytes.
use std::{
    collections::{BTreeMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Multipart, OriginalUri, Query, State},
    http::{StatusCode as Status, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, NaiveDate, Utc};
use dcl_auth::{
    AuthChain, AuthLinkType, Wallet, is_canonical_cid, is_canonical_pointer, normalize_eth_address,
};
use reqwest::{
    Client, Url,
    multipart::{Form, Part},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, SemaphorePermit, watch};
use tokio::time::timeout;
const RECEIVE: Duration = Duration::from_secs(300);
const IDLE: Duration = Duration::from_secs(30);
const FORWARD: Duration = Duration::from_secs(600);
const FORWARD_WAIT: Duration = Duration::from_secs(60);
const WAIT: Duration = Duration::from_secs(2);
const DRAIN: Duration = Duration::from_secs(10);

const MIB: usize = 1024 * 1024;
const MAX_ENTITY: usize = 10 * MIB;
const MAX_BATCH: usize = 256 * MIB;
const MAX_AGE: Duration = Duration::from_secs(300);

#[derive(clap::Args)]
pub struct Options {
    #[arg(long, env = "LINKER_BIND", default_value = "127.0.0.1:8090")]
    bind: SocketAddr,
    /// Optional loopback-only Prometheus listener.
    #[arg(long, env = "LINKER_METRICS_BIND")]
    metrics_bind: Option<String>,
    /// HTTPS origin advertised to clients on /about.
    #[arg(long, env = "LINKER_PUBLIC_URL")]
    public_url: Url,
    /// Fixed publishing origin, without /content.
    #[arg(long, env = "LINKER_CATALYST_URL")]
    catalyst_url: Url,
    #[arg(long, env = "LINKER_AUTHORIZATIONS_URL")]
    authorizations_url: Url,
    /// Mounted hex key. Never pass key material on the command line.
    #[arg(long, env = "LINKER_PRIVATE_KEY_FILE", hide_env_values = true)]
    private_key_file: PathBuf,
    /// Include grants marked onlyDev. Use only with a test wallet.
    #[arg(long, env = "LINKER_INCLUDE_DEV_GRANTS")]
    include_dev_grants: bool,
}

fn check_url(url: &Url, origin: bool) -> anyhow::Result<()> {
    ensure!(
        url.scheme() == "https"
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (!origin || url.path() == "/"),
        "expected an HTTPS URL without credentials, query or fragment"
    );
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    addresses: Vec<String>,
    plots: Vec<String>,
    #[serde(default)]
    only_dev: bool,
    start_date: Option<String>,
    end_date: Option<String>,
}

struct Lease {
    addresses: HashSet<String>,
    plots: HashSet<String>,
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
}

fn date(value: &str) -> anyhow::Result<DateTime<Utc>> {
    if let Ok(day) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return Ok(day.and_time(chrono::NaiveTime::MIN).and_utc());
    }
    Ok(DateTime::parse_from_rfc3339(value)?.to_utc())
}

fn parcel(s: &str) -> bool {
    is_canonical_pointer(s)
        && dcl_auth::parse_pointer(s)
            .is_some_and(|(x, y)| (-200..=200).contains(&x) && (-200..=200).contains(&y))
}

struct Grants {
    loaded: Instant,
    leases: Vec<Lease>,
}

impl Grants {
    fn parse(bytes: &[u8], dev: bool) -> anyhow::Result<Self> {
        let mut leases = Vec::new();
        let entries: Vec<&serde_json::value::RawValue> = serde_json::from_slice(bytes)?;
        for (index, raw) in entries.iter().enumerate() {
            let Ok(grant) = serde_json::from_str::<Grant>(raw.get()) else {
                tracing::warn!(index, "skipping malformed grant");
                continue;
            };
            if grant.only_dev && !dev {
                continue;
            }
            let (Ok(start), Ok(end)) = (
                grant.start_date.as_deref().map(date).transpose(),
                grant.end_date.as_deref().map(date).transpose(),
            ) else {
                tracing::warn!(index, "skipping grant with invalid date");
                continue;
            };
            let addresses = grant
                .addresses
                .iter()
                .filter_map(|a| normalize_eth_address(a))
                .collect::<HashSet<_>>();
            let plots = grant
                .plots
                .iter()
                .filter(|p| parcel(p))
                .cloned()
                .collect::<HashSet<_>>();
            if plots.len() != grant.plots.len() || addresses.len() != grant.addresses.len() {
                tracing::warn!(
                    index,
                    "ignored repeated or invalid grant addresses or plots"
                );
            }
            if !addresses.is_empty() && !plots.is_empty() {
                leases.push(Lease {
                    addresses,
                    plots,
                    start,
                    end,
                });
            }
        }
        Ok(Self {
            loaded: Instant::now(),
            leases,
        })
    }

    fn active(&self, owner: &str, now: DateTime<Utc>) -> impl Iterator<Item = &Lease> {
        self.leases.iter().filter(move |g| {
            g.addresses.contains(owner)
                && g.start.is_none_or(|d| now >= d)
                && g.end.is_none_or(|d| now <= d)
        })
    }

    // Re-evaluate windows at signing time, even between successful refreshes.
    fn authorize(&self, owner: &str, plots: &[String], now: DateTime<Utc>) -> ResultOf<()> {
        let allowed: HashSet<_> = self
            .active(owner, now)
            .flat_map(|g| g.plots.iter())
            .collect();
        if allowed.is_empty() || plots.is_empty() {
            return Err(no_grant());
        }
        let missing: Vec<_> = plots
            .iter()
            .filter(|p| !parcel(p) || !allowed.contains(p))
            .take(10)
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            return Err(error(
                Status::FORBIDDEN,
                &format!(
                    "Missing parcel access (up to 10 shown): {}",
                    missing.join("; ")
                ),
            ));
        }
        Ok(())
    }
}

struct Server {
    client: Client,
    public: String,
    peer: String,
    wallet: Wallet,
    grants: watch::Receiver<Option<Arc<Grants>>>,
    draining: AtomicBool,
    budget: Semaphore,
    forwards: Semaphore,
    creators: Mutex<BTreeMap<String, Weak<Semaphore>>>,
    reads: Semaphore,
}

type Shared = Arc<Server>;
#[derive(Debug)]
struct Failure(Status, Json<Value>);
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let mut response = (self.0, self.1).into_response();
        if self.0 == Status::SERVICE_UNAVAILABLE {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, header::HeaderValue::from_static("2"));
        }
        response
    }
}
type ResultOf<T> = Result<T, Failure>;

fn error(status: Status, message: &str) -> Failure {
    Failure(
        status,
        Json(json!({"error":status.canonical_reason().unwrap_or("Error"),"message":message})),
    )
}

fn bad(message: &str) -> Failure {
    error(Status::BAD_REQUEST, message)
}
fn forbidden() -> Failure {
    error(
        Status::FORBIDDEN,
        "Invalid creator signature or signed entity ID",
    )
}
fn no_grant() -> Failure {
    error(Status::FORBIDDEN, "No active grant for this wallet")
}
fn busy() -> Failure {
    error(Status::SERVICE_UNAVAILABLE, "Linker capacity reached")
}
async fn slot(limit: &Semaphore) -> ResultOf<SemaphorePermit<'_>> {
    timeout(WAIT, limit.acquire())
        .await
        .map_err(|_| busy())?
        .map_err(|_| busy())
}
fn upstream(err: reqwest::Error) -> Failure {
    let status = if err.is_timeout() {
        Status::GATEWAY_TIMEOUT
    } else {
        Status::BAD_GATEWAY
    };
    tracing::warn!(reason=%err.without_url(),"linker peer request failed");
    error(status, "Catalyst request failed")
}
impl Server {
    async fn forward_slot(
        &self,
        owner: &str,
    ) -> ResultOf<(OwnedSemaphorePermit, SemaphorePermit<'_>)> {
        // Wait for this creator first so its fourth batch cannot reserve the last global slot.
        timeout(FORWARD_WAIT, async {
            let limit = {
                let mut creators = self.creators.lock().await;
                creators.retain(|_, weak| weak.strong_count() > 0);
                let entry = creators.entry(owner.to_owned()).or_default();
                entry.upgrade().unwrap_or_else(|| {
                    let limit = Arc::new(Semaphore::new(3));
                    *entry = Arc::downgrade(&limit);
                    limit
                })
            };
            let creator = limit.acquire_owned().await.map_err(|_| busy())?;
            let global = self.forwards.acquire().await.map_err(|_| busy())?;
            Ok((creator, global))
        })
        .await
        .map_err(|_| busy())?
    }

    fn admit(&self) -> ResultOf<()> {
        if self.draining.load(Ordering::Acquire) {
            return Err(error(Status::SERVICE_UNAVAILABLE, "Linker draining"));
        }
        self.current().map(|_| ())
    }

    fn current(&self) -> ResultOf<Arc<Grants>> {
        self.grants
            .borrow()
            .as_ref()
            .filter(|s| s.loaded.elapsed() < MAX_AGE)
            .cloned()
            .ok_or_else(|| error(Status::SERVICE_UNAVAILABLE, "No current authorization list"))
    }
}

async fn bounded(res: reqwest::Response, limit: usize) -> ResultOf<Vec<u8>> {
    crate::http::read_body_capped(res, limit)
        .await
        .map_err(|e| match e.downcast::<reqwest::Error>() {
            Ok(err) => upstream(err),
            Err(_) => error(Status::BAD_GATEWAY, "Oversized upstream response"),
        })
}

async fn refresh(client: &Client, url: &Url, dev: bool) -> anyhow::Result<Grants> {
    let res = client
        .get(url.clone())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    ensure!(
        res.status() == Status::OK,
        "authorization source returned {}",
        res.status()
    );
    let data = crate::http::read_body_capped(res, 4 * MIB).await?;
    Grants::parse(&data, dev).context("invalid authorization document")
}

async fn refresh_once(
    client: &Client,
    url: &Url,
    dev: bool,
    tx: &watch::Sender<Option<Arc<Grants>>>,
) {
    match refresh(client, url, dev).await {
        Ok(list) => {
            tx.send_replace(Some(Arc::new(list)));
        }
        Err(reason) => tracing::warn!(%reason,"linker grant refresh failed"),
    }
}

fn registry() -> anyhow::Result<dcl_metrics::Registry> {
    use dcl_metrics::Descriptor;
    dcl_metrics::Registry::new(&[&[
        Descriptor::counter(
            "linker_ping_counter",
            "Linker health requests.",
            None,
            &["pathname"],
        ),
        Descriptor::counter(
            "linker_entity_upload_counter",
            "Deployment batches by result.",
            None,
            &["status"],
        ),
        Descriptor::counter(
            "linker_catalyst_throttled_counter",
            "Rate limits returned by the publishing peer.",
            None,
            &["partial"],
        ),
    ]])
}

pub async fn run(options: Options) -> anyhow::Result<()> {
    check_url(&options.public_url, true)?;
    check_url(&options.catalyst_url, true)?;
    check_url(&options.authorizations_url, false)?;
    ensure!(
        options.public_url != options.catalyst_url,
        "the linker cannot publish to itself"
    );
    let key = zeroize::Zeroizing::new(tokio::fs::read_to_string(options.private_key_file).await?);
    let wallet = Wallet::from_hex(&key).map_err(|_| anyhow::anyhow!("invalid linker key file"))?;
    drop(key);
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()?;
    let (tx, grants) = watch::channel(None);
    let state = Arc::new(Server {
        client: client.clone(),
        public: options.public_url.origin().ascii_serialization(),
        peer: options.catalyst_url.origin().ascii_serialization(),
        wallet,
        grants,
        draining: AtomicBool::new(false),
        budget: Semaphore::new(1024 * MIB),
        forwards: Semaphore::new(4),
        creators: Mutex::default(),
        reads: Semaphore::new(16),
    });
    let listener = tokio::net::TcpListener::bind(options.bind).await?;
    let _ = tracing_subscriber::fmt().try_init();
    if let Some(bind) = options.metrics_bind {
        registry()?.listen(
            dcl_metrics::PrometheusBuilder::new(),
            dcl_metrics::loopback_bind("LINKER_METRICS_BIND", &bind)?,
        )?;
    }
    let updater = tokio::spawn(async move {
        loop {
            refresh_once(
                &client,
                &options.authorizations_url,
                options.include_dev_grants,
                &tx,
            )
            .await;
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
    let result = axum::serve(listener, router(state.clone()))
        .with_graceful_shutdown(async move {
            crate::serve::shutdown_signal().await;
            state.draining.store(true, Ordering::Release);
            tokio::time::sleep(DRAIN).await;
        })
        .await;
    updater.abort();
    Ok(result?)
}

fn router(state: Shared) -> Router {
    Router::new()
        .route("/ping", get(health))
        .route("/health/live", get(health))
        .route("/health/ready", get(health))
        .route("/health/startup", get(health))
        .route("/about", get(about))
        .route("/content/available-content", get(available))
        .route("/content/entities", post(upload))
        .layer(DefaultBodyLimit::max(MAX_BATCH + 16 * MIB))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state)
}

async fn health(State(s): State<Shared>, OriginalUri(uri): OriginalUri) -> ResultOf<String> {
    dcl_metrics::counter!("linker_ping_counter", "pathname" => uri.path().to_owned()).increment(1);
    if matches!(uri.path(), "/health/ready" | "/health/startup") {
        s.admit()?;
    }
    Ok(uri.path().to_owned())
}

async fn about(State(s): State<Shared>) -> Json<Value> {
    let ready = s.admit().is_ok();
    Json(json!({
        "acceptingUsers": ready,
        "healthy": ready,
        "bff": {"healthy": false, "publicUrl": format!("{}/bff", s.public)},
        "comms": {"healthy": true, "protocol": "v3", "fixedAdapter": "offline:offline"},
        "configurations": {
            "networkId": 0, "globalScenesUrn": [], "scenesUrn": [], "realmName": "LinkerServer"
        },
        "content": {"healthy": ready, "publicUrl": format!("{}/content", s.public)},
        "lambdas": {"healthy": true, "publicUrl": format!("{}/lambdas", s.public)}
    }))
}

async fn relay(res: reqwest::Response, upload: bool) -> ResultOf<Response> {
    let status = res.status();
    if status.is_redirection() {
        return Err(error(Status::BAD_GATEWAY, "Unexpected Catalyst redirect"));
    }
    let retry = res.headers().get(header::RETRY_AFTER).cloned();
    let body = bounded(res, 4 * MIB).await?;
    let mut answer = if upload && !status.is_success() {
        let parsed = serde_json::from_slice::<Value>(&body).unwrap_or_default();
        let message = parsed["errors"]
            .as_array()
            .filter(|errors| !errors.is_empty())
            .map(|errors| {
                errors
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("; ")
            })
            .or_else(|| {
                parsed["message"]
                    .as_str()
                    .or_else(|| parsed["error"].as_str())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| String::from_utf8_lossy(&body).into_owned());
        (
            status,
            Json(json!({"error":"Catalyst upload failed","message":message})),
        )
            .into_response()
    } else {
        let status = if upload && status.is_success() && status != Status::ACCEPTED {
            Status::OK
        } else {
            status
        };
        (status, [(header::CONTENT_TYPE, "application/json")], body).into_response()
    };
    if let Some(value) = retry {
        answer.headers_mut().insert(header::RETRY_AFTER, value);
    }
    Ok(answer)
}

async fn available(State(s): State<Shared>, OriginalUri(uri): OriginalUri) -> ResultOf<Response> {
    let _slot = slot(&s.reads).await?;
    let mut url = Url::parse(&format!("{}/content/available-content", s.peer))
        .map_err(|_| bad("Invalid URL"))?;
    url.set_query(uri.query());
    relay(
        s.client
            .get(url)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(upstream)?,
        false,
    )
    .await
}

#[derive(Default)]
struct Batch {
    fields: BTreeMap<String, String>,
    files: BTreeMap<String, Bytes>,
}

impl Batch {
    async fn read<'a, T>(
        mut form: Multipart,
        budget: &'a Semaphore,
        check: impl FnOnce(&mut Self) -> ResultOf<T>,
    ) -> ResultOf<(Self, T, SemaphorePermit<'a>)> {
        let mut reserved = budget.try_acquire_many(0).map_err(|_| busy())?;
        let mut check = Some(check);
        let mut verified = None;
        let mut batch = Self::default();
        let mut total = 0;
        let mut text_bytes = 0;
        while let Some(mut field) = idle(form.next_field()).await?.map_err(form_error)? {
            let name = field
                .name()
                .ok_or_else(|| bad("Missing field name"))?
                .to_owned();
            let file = field.file_name().is_some() || is_canonical_cid(&name);
            if name.len() > 128
                || batch.fields.contains_key(&name)
                || batch.files.contains_key(&name)
            {
                return Err(bad("Invalid or repeated field"));
            }
            if file && !is_canonical_cid(&name) {
                return Err(bad("Invalid file hash"));
            }
            if file {
                if let Some(before_files) = check.take() {
                    verified = Some(before_files(&mut batch)?);
                }
            } else if verified.is_some() {
                return Err(bad("All fields must precede files"));
            }
            let limit = if file { 100 * MIB } else { 100 * 1024 };
            let mut data = Vec::new();
            while let Some(chunk) = idle(field.chunk()).await?.map_err(form_error)? {
                if file {
                    total += chunk.len();
                } else {
                    text_bytes += chunk.len();
                }
                if data.len() + chunk.len() > limit || total > MAX_BATCH || text_bytes > 256 * 1024
                {
                    return Err(error(Status::PAYLOAD_TOO_LARGE, "Upload limit exceeded"));
                }
                let size = u32::try_from(chunk.len()).map_err(|_| busy())?;
                reserved.merge(budget.try_acquire_many(size).map_err(|_| busy())?);
                data.extend_from_slice(&chunk);
            }
            if file {
                batch.files.insert(name, Bytes::from(data));
            } else {
                batch.fields.insert(
                    name,
                    String::from_utf8(data).map_err(|_| bad("Invalid text field"))?,
                );
            }
            if batch.files.len() > 3000 || batch.fields.len() > 100 {
                return Err(error(Status::PAYLOAD_TOO_LARGE, "Too many parts"));
            }
        }
        let proof = match check {
            Some(check) => check(&mut batch)?,
            None => verified.ok_or_else(forbidden)?,
        };
        Ok((batch, proof, reserved))
    }

    // The CLI sends both encodings. Never let them select different principals.
    fn auth(&mut self) -> ResultOf<AuthChain> {
        let json = self
            .fields
            .remove("authChain")
            .map(|v| serde_json::from_str::<AuthChain>(&v))
            .transpose()
            .map_err(|_| forbidden())?;
        let indexed = crate::content::create_entity::extract_auth_chain_from_fields(&self.fields)
            .map_err(|_| forbidden())?
            .map(serde_json::from_value::<AuthChain>)
            .transpose()
            .map_err(|_| forbidden())?;
        if let (Some(a), Some(b)) = (&json, &indexed)
            && (a.len() != b.len()
                || a.iter().zip(b).any(|(a, b)| {
                    a.link_type != b.link_type
                        || a.payload != b.payload
                        || a.signature.as_deref().unwrap_or_default()
                            != b.signature.as_deref().unwrap_or_default()
                }))
        {
            return Err(forbidden());
        }
        indexed.or(json).ok_or_else(forbidden)
    }
}

async fn receive<T>(read: impl Future<Output = ResultOf<T>>) -> ResultOf<T> {
    timeout(RECEIVE, read)
        .await
        .map_err(|_| error(Status::REQUEST_TIMEOUT, "Upload timed out"))?
}

async fn idle<T>(read: impl Future<Output = T>) -> ResultOf<T> {
    timeout(IDLE, read)
        .await
        .map_err(|_| error(Status::REQUEST_TIMEOUT, "Idle upload"))
}

fn form_error(err: axum::extract::multipart::MultipartError) -> Failure {
    error(err.status(), "Invalid multipart body")
}

fn creator(chain: &AuthChain, id: &str) -> ResultOf<String> {
    let [first, middle @ .., last] = chain.as_slice() else {
        return Err(forbidden());
    };
    if first.link_type != AuthLinkType::SIGNER
        || last.link_type != AuthLinkType::EcdsaSignedEntity
        || middle
            .iter()
            .any(|l| l.link_type != AuthLinkType::EcdsaEphemeral)
        || !dcl_auth::is_valid_auth_chain(chain)
    {
        return Err(forbidden());
    }
    dcl_auth::verify_auth_chain(chain, id, None).map_err(|e| match e {
        dcl_auth::AuthError::EphemeralExpired { .. } => {
            error(Status::FORBIDDEN, "Creator delegation expired")
        }
        _ => forbidden(),
    })?;
    normalize_eth_address(&first.payload).ok_or_else(forbidden)
}

#[derive(Deserialize)]
struct Scene {
    #[serde(rename = "type")]
    kind: String,
    metadata: Metadata,
    pointers: Vec<String>,
    #[serde(default)]
    content: Vec<Resource>,
}
#[derive(Deserialize)]
struct Metadata {
    scene: Footprint,
}
#[derive(Deserialize)]
struct Footprint {
    base: String,
    parcels: Vec<String>,
}
#[derive(Deserialize)]
struct Resource {
    hash: String,
}

fn checked_scene(id: &str, bytes: &[u8]) -> ResultOf<Scene> {
    if bytes.len() > MAX_ENTITY {
        return Err(bad("Entity exceeds 10 MiB"));
    }
    if !dcl_auth::verify_hash(bytes, id)
        && !(id.starts_with("Qm") && dcl_auth::hash_bytes_v0_unixfs(bytes) == id)
    {
        return Err(bad("The entity file does not hash to the entity id"));
    }
    let scene: Scene = serde_json::from_slice(bytes).map_err(|_| bad("Invalid scene entity"))?;
    if scene.kind != "scene" || scene.pointers.is_empty() || scene.pointers.len() > 401 * 401 {
        return Err(bad("Expected a LAND scene with parcels"));
    }
    if !crate::content::validator::validate_scene_parcels_match_pointers(
        Some(&json!({"scene":{"base":scene.metadata.scene.base,"parcels":scene.metadata.scene.parcels}})),
        &scene.pointers,
    )
    .is_ok()
    {
        return Err(bad(
            "Scene metadata and pointers must name the same parcels",
        ));
    }
    Ok(scene)
}

fn signed_form(
    wallet: &Wallet,
    id: &str,
    partial: bool,
    files: BTreeMap<String, Bytes>,
) -> ResultOf<Form> {
    let signed = dcl_auth::create_simple_auth_chain(wallet, id)
        .map_err(|_| error(Status::INTERNAL_SERVER_ERROR, "Deployment signing failed"))?;
    let mut form = Form::new().text("entityId", id.to_owned());
    if partial {
        form = form.text("partial", "true");
    }
    for i in 0..2 {
        for field in ["type", "payload", "signature"] {
            let value = signed[i][field]
                .as_str()
                .ok_or_else(|| error(Status::INTERNAL_SERVER_ERROR, "Invalid signature format"))?;
            form = form.text(format!("authChain[{i}][{field}]"), value.to_owned());
        }
    }
    for (cid, bytes) in files {
        let part =
            Part::stream_with_length(bytes.clone(), bytes.len() as u64).file_name(cid.clone());
        form = form.part(cid, part);
    }
    Ok(form)
}

#[derive(Deserialize)]
struct Flags {
    partial: Option<String>,
}

async fn upload(
    State(s): State<Shared>,
    Query(flags): Query<Flags>,
    form: Multipart,
) -> ResultOf<Response> {
    let result = deploy(&s, flags, form).await;
    if let Err(Failure(status, detail)) = &result {
        tracing::warn!(%status,reason=%detail.0["message"],"linker refused upload");
    }
    let label = match &result {
        Ok(response) if response.status() == Status::ACCEPTED => "staged",
        Ok(response) if response.status().is_success() => "success",
        Err(Failure(Status::FORBIDDEN, _)) => "forbidden",
        Err(Failure(Status::BAD_REQUEST | Status::PAYLOAD_TOO_LARGE, _)) => "invalid_request",
        _ => "error",
    };
    dcl_metrics::counter!("linker_entity_upload_counter", "status" => label).increment(1);
    result
}

fn record_throttle(status: Status, partial: bool) {
    if status == Status::TOO_MANY_REQUESTS {
        let label = if partial { "true" } else { "false" };
        dcl_metrics::counter!("linker_catalyst_throttled_counter", "partial" => label).increment(1);
    }
}

struct Proof {
    id: String,
    partial: bool,
    chain: AuthChain,
    owner: String,
}
fn before_files(s: &Server, batch: &mut Batch, flags: Flags) -> ResultOf<Proof> {
    let id = batch
        .fields
        .remove("entityId")
        .ok_or_else(|| bad("Missing entity id"))?;
    let field = batch.fields.remove("partial");
    if field.as_deref().is_some_and(|v| v != "true")
        || (flags.partial.is_some() && flags.partial != field)
    {
        return Err(bad("Invalid or conflicting partial flag"));
    }
    let partial = field.is_some();
    if !is_canonical_cid(&id) || (partial && id.starts_with("Qm")) {
        return Err(bad("Invalid entity id"));
    }
    let chain = batch.auth()?;
    let owner = creator(&chain, &id)?;
    if s.current()?.active(&owner, Utc::now()).next().is_none() {
        tracing::warn!(%id,%owner,"no active linker grant");
        return Err(no_grant());
    }
    Ok(Proof {
        id,
        partial,
        chain,
        owner,
    })
}

async fn deploy(s: &Server, flags: Flags, form: Multipart) -> ResultOf<Response> {
    s.admit()?;
    let (
        batch,
        Proof {
            id,
            partial,
            chain,
            owner,
        },
        _reserved,
    ) = receive(Batch::read(form, &s.budget, |batch| {
        before_files(s, batch, flags)
    }))
    .await?;
    let _forward = s.forward_slot(&owner).await?;
    let bytes = match batch.files.get(&id) {
        Some(data) => data.clone(),
        None if partial => {
            let res = s
                .client
                .get(format!("{}/content/contents/{id}", s.peer))
                .timeout(Duration::from_secs(20))
                .send()
                .await
                .map_err(upstream)?;
            record_throttle(res.status(), true);
            if res.status() == Status::NOT_FOUND {
                return Err(bad("First batch must include the entity file"));
            }
            if res.status() != Status::OK {
                if res.status().is_success() {
                    return Err(error(
                        Status::BAD_GATEWAY,
                        "Unexpected staged entity status",
                    ));
                }
                return relay(res, true).await;
            }
            if res.content_length().is_some_and(|n| n > MAX_ENTITY as u64) {
                return Err(bad("Entity exceeds 10 MiB"));
            }
            Bytes::from(bounded(res, MAX_ENTITY).await?)
        }
        None => return Err(bad("Missing entity file")),
    };
    let cid = id.clone();
    let scene = tokio::task::spawn_blocking(move || checked_scene(&cid, &bytes))
        .await
        .map_err(|_| error(Status::INTERNAL_SERVER_ERROR, "Scene verification failed"))??;
    let declared: HashSet<_> = scene.content.iter().map(|c| c.hash.as_str()).collect();
    if batch
        .files
        .keys()
        .any(|cid| cid != &id && !declared.contains(cid.as_str()))
    {
        return Err(bad("File not referenced by the scene"));
    }
    // A slow body or staged read can outlive the delegation or its grants.
    creator(&chain, &id)?;
    s.current()?
        .authorize(&owner, &scene.pointers, Utc::now())
        .inspect_err(|_| tracing::warn!(%id,%owner,"refused linker parcels"))?;
    let signed = signed_form(&s.wallet, &id, partial, batch.files)?;
    let query = if partial { "?partial=true" } else { "" };
    tracing::info!(%id, %owner, partial, "forwarding signed scene upload");
    let res = forward(
        &s.client,
        &format!("{}/content/entities{query}", s.peer),
        signed,
    )
    .await?;
    record_throttle(res.status(), partial);
    tracing::info!(%id, %owner, partial, status = res.status().as_u16(), "delegated scene upload");
    relay(res, true).await
}

async fn forward(client: &Client, url: &str, signed: Form) -> ResultOf<reqwest::Response> {
    client
        .post(url)
        .timeout(FORWARD)
        .header("x-upload-origin", "dcl_linker")
        .header("X-Extend-CF-Timeout", "600")
        .multipart(signed)
        .send()
        .await
        .map_err(upstream)
}

#[cfg(test)]
#[path = "linker_tests.rs"]
mod tests;
