//! A web build of the explorer, served from its directory with the headers that isolate the page:
//! without them the engine has no shared memory and does not start.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;

use anyhow::{Context, Result, ensure};
use axum::Router;
use axum::http::{HeaderName, HeaderValue, Response, header};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tower_http::services::ServeDir;

const HEADERS: [(HeaderName, HeaderValue); 4] = [
    (
        HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    ),
    (
        HeaderName::from_static("cross-origin-embedder-policy"),
        HeaderValue::from_static("credentialless"),
    ),
    (
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("cross-origin"),
    ),
    // a build replaced in its directory must not be read from a cache
    (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
];

/// The build being served; dropping it stops the server.
pub struct Site {
    pub address: SocketAddr,
    /// What the build says it was made from (`/build-info.json`, `revision`).
    pub revision: String,
    task: JoinHandle<()>,
}

impl Drop for Site {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Site {
    /// Serves the build in `directory` on a free loopback port. Refuses a directory without a
    /// build, and a build whose revision does not begin with `expected`.
    pub async fn serve(directory: &Path, expected: Option<&str>) -> Result<Self> {
        ensure!(
            directory.join("index.html").is_file(),
            "{} is no web build: it has no index.html",
            directory.display()
        );
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .context("binding the web build's server")?;
        let address = listener.local_addr()?;
        let app = Router::new()
            .fallback_service(ServeDir::new(directory))
            .layer(axum::middleware::map_response(isolate));
        let site = Self {
            address,
            revision: String::new(),
            task: tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            }),
        };
        let revision = read_revision(address)
            .await
            .with_context(|| format!("the build in {}", directory.display()))?;
        if let Some(expected) = expected {
            ensure!(
                revision.starts_with(expected),
                "the build in {} is {revision}, not {expected}",
                directory.display()
            );
        }
        let mut site = site;
        site.revision = revision;
        Ok(site)
    }
}

async fn isolate<B>(mut response: Response<B>) -> Response<B> {
    response.headers_mut().extend(HEADERS);
    response
}

/// The revision as a client of the server reads it.
async fn read_revision(address: SocketAddr) -> Result<String> {
    let answer = reqwest::get(format!("http://{address}/build-info.json"))
        .await?
        .error_for_status()
        .context("it has no build-info.json")?;
    let info: Value = answer
        .json()
        .await
        .context("its build-info.json is not JSON")?;
    let revision = info["revision"].as_str().unwrap_or_default();
    ensure!(
        !revision.is_empty(),
        "its build-info.json names no revision"
    );
    Ok(revision.to_owned())
}
