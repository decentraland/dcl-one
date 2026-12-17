//! Public Drive video for Cast viewers. The browser supplies an ID and an
//! optional single byte range. Google receives neither viewer credentials
//! nor a caller-controlled host. Check and pin every redirect separately.
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use futures::StreamExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use url::Url;

use super::http::PresenterState;
use super::ssrf;
use crate::shared::routing::get;

// The permit covers DNS, redirects and the downstream response body. Never
// queue behind a slow viewer or take a presentation's render/upload slot.
const MAX_STREAMS: usize = 64;
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
const STREAM_TIMEOUT: Duration = Duration::from_secs(600);
const DRIVE_HOST: &str = "drive.usercontent.google.com";

struct Access {
    presenter: PresenterState,
    allowed: HashSet<String>,
    streams: Arc<Semaphore>,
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
        }))
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// As in Cast, ignore a malformed, suffix or multi-range request.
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
    if !end.is_empty() && end.parse::<u64>().ok()? < start {
        return None;
    }
    HeaderValue::from_str(raw).ok()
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
    let mut url = Url::parse(&format!(
        "https://{DRIVE_HOST}/download?id={id}&export=download&authuser=0&confirm=t"
    ))
    .ok()?;
    for _ in 0..5 {
        let addresses = ssrf::resolve_public(allowed_host(&url)?).await.ok()?;
        let client = ssrf::pinned_client(&url, &addresses, &ssrf::Guard::STRICT).ok()?;
        let mut request = client.get(url.clone()).timeout(STREAM_TIMEOUT);
        if let Some(range) = &range {
            request = request.header(header::RANGE, range);
        }
        let response = request.send().await.ok()?;
        if !response.status().is_redirection() {
            return Some(response);
        }
        url = url
            .join(response.headers().get(header::LOCATION)?.to_str().ok()?)
            .ok()?;
    }
    None
}

fn error(status: StatusCode, message: &'static str) -> Response {
    (status, Json(serde_json::json!({"error": message}))).into_response()
}

fn failed() -> Response {
    error(StatusCode::BAD_GATEWAY, "Failed to stream file")
}

fn stream(upstream: reqwest::Response, permit: OwnedSemaphorePermit) -> Response {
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
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !content_type.starts_with("video/") && content_type != "application/octet-stream" {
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
    let stream = upstream.bytes_stream().map(move |chunk| {
        let _hold = &permit;
        chunk.map_err(|_| std::io::Error::other("Drive stream interrupted"))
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
    if !access.allowed.contains(id.as_ref())
        && !access
            .presenter
            .as_ref()
            .is_some_and(|p| p.is_drive_file_playing(&id))
    {
        return error(StatusCode::FORBIDDEN, "Not allowed to access this file");
    }
    let Ok(permit) = access.streams.clone().try_acquire_owned() else {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many active video streams",
        );
    };
    match tokio::time::timeout(OPEN_TIMEOUT, open(&id, byte_range(request.headers()))).await {
        Ok(Some(response)) => stream(response, permit),
        _ => failed(),
    }
}

#[cfg(test)]
mod tests;
