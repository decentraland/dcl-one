//! Public Drive video for Cast viewers. The browser supplies an ID and an
//! optional single byte range. Google receives neither viewer credentials
//! nor a caller-controlled host. Check and pin every redirect separately.
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::shared::client_ip::{client_ip, source_key};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use futures::StreamExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use url::Url;

use super::http::PresenterState;
use super::ssrf;
use crate::shared::routing::get;

// The permit covers DNS, redirects and the downstream response body. Never
// queue behind a slow viewer or take a presentation's render/upload slot.
const MAX_STREAMS: usize = 64;
const PER_SOURCE: usize = 8;
const RANGE_WINDOW: u64 = 8 * 1024 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
const STREAM_TIMEOUT: Duration = Duration::from_secs(600);
const DRIVE_HOST: &str = "drive.usercontent.google.com";

struct Access {
    presenter: PresenterState,
    allowed: HashSet<String>,
    streams: Arc<Semaphore>,
    clients: Mutex<HashMap<String, Weak<Semaphore>>>,
}

impl Access {
    fn reserve(&self, headers: &HeaderMap) -> Option<(OwnedSemaphorePermit, OwnedSemaphorePermit)> {
        let global = self.streams.clone().try_acquire_owned().ok()?;
        // The HTTP ingress pins forwarding headers to the peer unless it
        // trusts the backend proxy. Group IPv6 by /64 as for downloads.
        let key = source_key(&client_ip(headers));
        let mut clients = self.clients.lock();
        clients.retain(|_, slots| slots.strong_count() != 0);
        let slots = clients.entry(key).or_default();
        let client = slots.upgrade().unwrap_or_else(|| {
            let client = Arc::new(Semaphore::new(PER_SOURCE));
            *slots = Arc::downgrade(&client);
            client
        });
        Some((global, client.try_acquire_owned().ok()?))
    }
}

pub(super) fn router(presenter: PresenterState, ids: &str, origin: Option<&str>) -> Router {
    let allowed = ids
        .split(',')
        .map(str::trim)
        .filter(|id| valid_id(id))
        .map(str::to_owned)
        .collect();
    let origin = origin.and_then(|value| HeaderValue::from_str(value).ok());
    Router::new()
        .route("/api/drive-video", get(video))
        .layer(axum::middleware::from_fn(
            move |request: Request, next: Next| {
                let origin = origin.clone();
                async move {
                    let mut response = super::CORS.run(request, next).await;
                    let headers = response.headers_mut();
                    if let Some(origin) = origin {
                        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
                    }
                    headers.insert(
                        header::ACCESS_CONTROL_EXPOSE_HEADERS,
                        HeaderValue::from_static("Content-Range, Accept-Ranges, Content-Length"),
                    );
                    headers.insert(
                        header::CACHE_CONTROL,
                        HeaderValue::from_static("private, no-store"),
                    );
                    response
                }
            },
        ))
        .with_state(Arc::new(Access {
            presenter,
            allowed,
            streams: Arc::new(Semaphore::new(MAX_STREAMS)),
            clients: Mutex::default(),
        }))
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Accept one forward range and limit the requested window.
fn byte_range(headers: &HeaderMap) -> Option<HeaderValue> {
    let mut values = headers.get_all(header::RANGE).iter();
    let raw = values.next()?.to_str().ok()?.trim();
    if values.next().is_some() {
        return None;
    }
    let (start, end) = raw.strip_prefix("bytes=")?.split_once('-')?;
    if !start.bytes().chain(end.bytes()).all(|b| b.is_ascii_digit()) {
        return None;
    }
    let start = start.parse::<u64>().ok()?;
    let last = start.saturating_add(RANGE_WINDOW - 1);
    let end = if end.is_empty() {
        last
    } else {
        end.parse::<u64>().ok()?.min(last)
    };
    if end < start {
        return None;
    }
    HeaderValue::from_str(&format!("bytes={start}-{end}")).ok()
}

fn allowed_host(url: &Url) -> Option<&str> {
    let host = url.host_str()?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (matches!(host, DRIVE_HOST | "drive.google.com")
            || host.ends_with(".googleusercontent.com")))
    .then_some(host)
}

pub(super) async fn open(id: &str, range: Option<HeaderValue>) -> Option<reqwest::Response> {
    let url = format!("https://{DRIVE_HOST}/download?id={id}&export=download&authuser=0&confirm=t");
    ssrf::open_pinned(
        &url,
        &ssrf::Guard::STRICT,
        |url| allowed_host(url).is_some(),
        |request| {
            let request = request.timeout(STREAM_TIMEOUT);
            match &range {
                Some(value) => request.header(header::RANGE, value),
                None => request,
            }
        },
    )
    .await
    .ok()
}

fn error(status: StatusCode, message: &'static str) -> Response {
    (status, Json(serde_json::json!({"error": message}))).into_response()
}

fn failed() -> Response {
    error(StatusCode::BAD_GATEWAY, "Failed to stream file")
}

fn stream(
    upstream: reqwest::Response,
    permit: impl Send + 'static,
    ranged: bool,
    active: impl Fn() -> bool + Send + Sync + 'static,
) -> Response {
    let status = upstream.status();
    let headers = upstream.headers();
    match status {
        StatusCode::NOT_FOUND | StatusCode::FORBIDDEN => {
            return error(StatusCode::NOT_FOUND, "File not found or not accessible");
        }
        StatusCode::RANGE_NOT_SATISFIABLE => {
            let mut response = status.into_response();
            if let Some(value) = headers.get(header::CONTENT_RANGE) {
                response
                    .headers_mut()
                    .insert(header::CONTENT_RANGE, value.clone());
            }
            return response;
        }
        StatusCode::OK => {}
        StatusCode::PARTIAL_CONTENT if headers.contains_key(header::CONTENT_RANGE) => {}
        _ => return failed(),
    }
    // A sign-in or virus-scan interstitial can arrive as HTTP 200.
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !content_type.starts_with("video/") || content_type.len() <= "video/".len() {
        return failed();
    }
    // Refuse a server that ignores our window and returns a whole movie.
    if ranged
        && headers
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .is_none_or(|n| n > RANGE_WINDOW)
    {
        return failed();
    }
    let mut out = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_DISPOSITION, "attachment")
        .header(header::ACCEPT_RANGES, "bytes");
    for key in [header::CONTENT_LENGTH, header::CONTENT_RANGE] {
        if let Some(value) = headers.get(&key) {
            out = out.header(key, value);
        }
    }
    // The response body may stop being polled when a viewer stops reading.
    // A one-chunk relay lets us release both permits and close the upstream
    // socket even in that case. A clean EOF is signalled explicitly.
    let (tx, rx) = mpsc::channel(1);
    let active = Arc::new(active);
    let authorized = active.clone();
    crate::shared::task::spawn(async move {
        let _hold = permit;
        let mut body = upstream.bytes_stream();
        let mut remaining = if ranged { RANGE_WINDOW } else { u64::MAX };
        let forward = async {
            loop {
                let next = async {
                    let chunk = match body.next().await {
                        Some(Ok(bytes)) => {
                            remaining = remaining.checked_sub(bytes.len() as u64)?;
                            Some(bytes)
                        }
                        Some(Err(_)) => return None,
                        None => None,
                    };
                    let done = chunk.is_none();
                    tx.send(chunk).await.ok()?;
                    Some(done)
                };
                if !matches!(
                    tokio::time::timeout(IDLE_TIMEOUT, next).await,
                    Ok(Some(false))
                ) {
                    break;
                }
            }
        };
        let revoked = async {
            while authorized() {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        };
        tokio::select! {
            _ = tx.closed() => (),
            _ = revoked => (),
            _ = forward => (),
        }
    });
    let stream = futures::stream::try_unfold(rx, move |mut rx| {
        let active = active.clone();
        async move {
            match rx.recv().await {
                Some(None) => Ok(None),
                Some(Some(bytes)) if active() => Ok(Some((bytes, rx))),
                _ => Err(std::io::Error::other("Drive stream interrupted")),
            }
        }
    });
    out.body(Body::from_stream(stream))
        .unwrap_or_else(|_| failed())
}

async fn video(State(access): State<Arc<Access>>, request: Request) -> Response {
    let query = request.uri().query().unwrap_or_default();
    let Some((_, id)) = url::form_urlencoded::parse(query.as_bytes())
        .find(|(name, _)| name == "fileId")
        .filter(|(_, id)| valid_id(id))
    else {
        return error(StatusCode::BAD_REQUEST, "Missing or invalid fileId");
    };
    let session = if access.allowed.contains(id.as_ref()) {
        None
    } else if let Some(session) = access.presenter.as_ref().and_then(|p| p.drive_session(&id)) {
        Some(session)
    } else {
        return error(StatusCode::FORBIDDEN, "Not allowed to access this file");
    };
    let range = byte_range(request.headers());
    if range.is_none() && request.headers().contains_key(header::RANGE) {
        return error(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Expected a single forward byte range",
        );
    }
    let Some(permit) = access.reserve(request.headers()) else {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many active video streams",
        );
    };
    let ranged = range.is_some();
    let Ok(Some(response)) = tokio::time::timeout(OPEN_TIMEOUT, open(&id, range)).await else {
        return failed();
    };
    let id = id.into_owned();
    let active = move || {
        session.as_ref().is_none_or(|session| {
            access
                .presenter
                .as_ref()
                .is_some_and(|p| p.drive_session_active(session, &id))
        })
    };
    if !active() {
        return error(StatusCode::FORBIDDEN, "Not allowed to access this file");
    }
    stream(response, permit, ranged, active)
}

#[cfg(test)]
mod tests;
