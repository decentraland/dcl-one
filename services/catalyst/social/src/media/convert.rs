//! `GET /convert` and `/media/convert?url=<http(s) url>[&width=]`: the
//! stand-in for `metamorph-api.decentraland.org` the web tier's image
//! derivatives call. A URL under this node's own `/content/contents/` is
//! read from the blob store. Any other source is fetched only when the node
//! allows remote sources (`MEDIA_CONVERT_REMOTE_SOURCES`, the mirror
//! posture's), through the process's guarded client ([`Outbound`]: every
//! hop resolved and pinned to a public address, redirects re-checked);
//! otherwise it is refused with 403 and nothing is sent. A content file
//! (`.../content/contents/<cid>` on any host) is read from the blob store
//! first, filled through read-through when it is on, and only then fetched
//! from the host the URL names: peers rate-limit an address that asks them
//! for many uncached files, and the sync sources are asked once per file.
//! A source is capped at 64 MiB (8 MiB for a thumbnail source). PNG, JPEG, GIF,
//! WebP, AVIF, MP4 and WebM are returned with a content type derived from their
//! first bytes and `public, max-age=86400`. Videos require no `width`; they are never
//! transcoded. Upstream errors use local, non-cacheable text. HEAD follows the
//! same bounded fetch and validation as GET, with the response body removed.
//! Without `width`, a source over 2 MiB is sent as it is read: a stored file
//! under a handoff pin, a remote one by a task ([`relay`]) that ends it after
//! [`RELAY_STEP`] without progress, once it falls behind [`RELAY_RATE`], or
//! after [`RELAY_TIME`] in all. A smaller one is read whole first. A request
//! that waits [`THUMBNAIL_WAIT`] for its turn ([`OriginalLimits`]) answers 503
//! `Retry-After: 1`; so does, at once, an original of an unstated size that
//! proves larger while no relay is free. A remote source that takes longer
//! than [`SOURCE_READ`] answers 504: to its status, and then to its first
//! [`TYPE_BYTES`] for an original over 2 MiB or of an unstated size, to its
//! last byte for any other source.
//! `width` (80, 160, 320, 640, 960) renders a bounded derivative with the
//! content routes' renderer. At most [`THUMBNAIL_SLOTS`] thumbnail sources
//! are in hand at once (the memory bound); up to [`THUMBNAIL_QUEUE`] more
//! wait in line for [`THUMBNAIL_WAIT`], so a page's burst is served rather
//! than refused, and a request past the line, or one that waited out its
//! turn, answers 503 `Retry-After: 1`. Successful answers up to 2 MiB are
//! memoized for 5 minutes per representation and source, 256 of them, and a memoized
//! answer never waits for a slot; concurrent misses of one key share one
//! fetch and its refusal, unless the request that fetched had waited out its
//! turn. The native route serves a final JPEG or PNG for WebP
//! and GIF event posters, using the same source limits and slots as a thumbnail.

// Decodes untrusted input: malformed bytes must not panic.
#![deny(clippy::indexing_slicing, clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures::{StreamExt, stream};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, SemaphorePermit, mpsc};
use tokio::time::{Instant, timeout, timeout_at};

use crate::http::read_body_capped;
use crate::shared::cache::TtlMap;
use crate::shared::client_ip;
use crate::shared::limits::ClientSlots;
use crate::storage::gc::handoff::Served;

use super::{ConvertSources, SharedState};

const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_THUMBNAIL_SOURCE_BYTES: usize = 8 * 1024 * 1024;
pub const CONVERT_CACHE_TTL: Duration = Duration::from_secs(300);
pub const CONVERT_CACHE_MAX_BODY: usize = 2 * 1024 * 1024;
const CONVERT_CACHE_MAX_ENTRIES: usize = 256;
/// The first bytes of a file its type is read from.
const TYPE_BYTES: usize = 64 * 1024;
/// Thumbnail sources in hand at once, each up to 8 MiB.
pub const THUMBNAIL_SLOTS: usize = 16;
/// Thumbnail requests waiting for a slot beyond those holding one.
pub const THUMBNAIL_QUEUE: usize = 256;
/// The longest a queued request waits for its slot.
pub const THUMBNAIL_WAIT: Duration = Duration::from_secs(20);
/// The longest a remote source is read before its answer starts.
const SOURCE_READ: Duration = Duration::from_secs(20);
/// The longest a relayed original takes to pass one more part on: what the gateway gives a
/// client that takes nothing.
const RELAY_STEP: Duration = Duration::from_secs(60);
/// The bytes a second a relayed original passes on at least, on average after its first
/// [`RELAY_STEP`].
const RELAY_RATE: u32 = 32 * 1024;
/// The longest a relayed original takes in all: 64 MiB at about 110 KiB a second.
const RELAY_TIME: Duration = Duration::from_secs(600);
const THUMBNAILS_BUSY: &str = "Thumbnail service busy";
const ORIGINALS_BUSY: &str = "Media service busy";

/// One converted answer: status, content type, body.
pub type Converted = (u16, String, Bytes);

pub fn cache() -> TtlMap<String, Converted> {
    TtlMap::bounded(CONVERT_CACHE_TTL, CONVERT_CACHE_MAX_ENTRIES)
}

pub fn slots() -> Slots {
    Slots::new(THUMBNAIL_SLOTS, THUMBNAIL_QUEUE)
}

/// The originals in hand at once.
pub struct OriginalLimits {
    /// MiB of stored files of at most [`CONVERT_CACHE_MAX_BODY`], while they are read.
    stored: Arc<Semaphore>,
    /// MiB of remote ones of such a size, while they are read; one of an unstated size counts
    /// here until it proves larger.
    remote: Arc<Semaphore>,
    /// Larger remote ones, until they are sent; each holds about 4 MiB at most: the 2 MiB read
    /// first and what the two connections buffer.
    relays: Arc<Semaphore>,
    /// Remote ones of one client.
    clients: ClientSlots,
}

impl Default for OriginalLimits {
    fn default() -> Self {
        Self {
            stored: Arc::new(Semaphore::new(64)),
            remote: Arc::new(Semaphore::new(64)),
            relays: Arc::new(Semaphore::new(64)),
            clients: ClientSlots::new(16),
        }
    }
}

#[derive(Deserialize)]
pub struct ConvertParams {
    pub url: String,
    pub width: Option<u32>,
}

fn build_response(status: StatusCode, content_type: &str, body: impl Into<Body>) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );
    (status, headers, body.into()).into_response()
}

pub async fn response_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if !response.status().is_success() {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

fn media_content_type(body: &[u8]) -> Result<String, Response> {
    let kind = match image::guess_format(body) {
        Ok(
            format @ (image::ImageFormat::Png
            | image::ImageFormat::Jpeg
            | image::ImageFormat::Gif
            | image::ImageFormat::WebP
            | image::ImageFormat::Avif),
        ) => Some(format.to_mime_type()),
        _ if is_mp4(body) => Some("video/mp4"),
        _ if is_webm(body) => Some("video/webm"),
        _ => None,
    };
    kind.map(str::to_string)
        .ok_or_else(|| StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response())
}

fn is_mp4(body: &[u8]) -> bool {
    let Some((size, rest)) = body.split_first_chunk::<4>() else {
        return false;
    };
    if rest.get(..4) != Some(b"ftyp".as_slice()) {
        return false;
    }
    let size = u32::from_be_bytes(*size);
    let (size, offset) = if size == 1 {
        let Some(extended) = rest.get(4..).and_then(<[u8]>::first_chunk::<8>) else {
            return false;
        };
        (u64::from_be_bytes(*extended), 16)
    } else {
        (u64::from(size), 8)
    };
    let Ok(size) = usize::try_from(size) else {
        return false;
    };
    if size < offset + 8 || (size - offset) % 4 != 0 {
        return false;
    }
    let Some(payload) = body.get(offset..size) else {
        return false;
    };
    let (Some(major), Some(compatible)) = (payload.get(..4), payload.get(8..)) else {
        return false;
    };
    let brands = || {
        major
            .as_chunks::<4>()
            .0
            .iter()
            .chain(compatible.as_chunks::<4>().0.iter())
    };
    if brands().any(|brand| matches!(brand, b"avif" | b"avis")) {
        return false;
    }
    brands().any(|brand| {
        brand.starts_with(b"mp4")
            || matches!(
                brand,
                b"isom"
                    | b"iso2"
                    | b"iso3"
                    | b"iso4"
                    | b"iso5"
                    | b"iso6"
                    | b"avc1"
                    | b"M4V "
                    | b"dash"
            )
    })
}

fn ebml_vint(input: &mut &[u8], id: bool) -> Option<u64> {
    let first = *input.first()?;
    let length = first.leading_zeros() as usize + 1;
    if length > if id { 4 } else { 8 } {
        return None;
    }
    let bytes = input.get(..length)?;
    let mut value = u64::from(if id {
        first
    } else {
        first & (0x7f >> (length - 1))
    });
    for byte in bytes.iter().skip(1) {
        value = (value << 8) | u64::from(*byte);
    }
    if !id && value == (1_u64 << (7 * length)) - 1 {
        return None;
    }
    *input = input.get(length..)?;
    Some(value)
}

fn is_webm(body: &[u8]) -> bool {
    let mut input = body;
    if ebml_vint(&mut input, true) != Some(0x1a45dfa3) {
        return false;
    }
    let Some(length) = ebml_vint(&mut input, false).and_then(|n| usize::try_from(n).ok()) else {
        return false;
    };
    if length > 4096 {
        return false;
    }
    let Some(mut header) = input.get(..length) else {
        return false;
    };
    let mut doctype = None;
    while !header.is_empty() {
        let Some(id) = ebml_vint(&mut header, true) else {
            return false;
        };
        let Some(length) = ebml_vint(&mut header, false).and_then(|n| usize::try_from(n).ok())
        else {
            return false;
        };
        let Some((value, rest)) = header.split_at_checked(length) else {
            return false;
        };
        if id == 0x4282 {
            if doctype.is_some() {
                return false;
            }
            doctype = Some(value);
        }
        header = rest;
    }
    doctype == Some(b"webm".as_slice())
}

/// A bounded line in front of a bounded number of slots.
pub struct Slots {
    slots: Semaphore,
    /// Slots plus line: a request that cannot take one is refused at once.
    admitted: Semaphore,
}

impl Slots {
    pub fn new(slots: usize, queue: usize) -> Self {
        Self {
            slots: Semaphore::new(slots),
            admitted: Semaphore::new(slots + queue),
        }
    }

    /// A place in line; `None` when the slots and the line are full.
    fn admit(&self) -> Option<SemaphorePermit<'_>> {
        self.admitted.try_acquire().ok()
    }

    /// A slot, waited for until `until`.
    async fn slot(&self, until: Instant) -> Option<SemaphorePermit<'_>> {
        timeout_at(until, self.slots.acquire()).await.ok()?.ok()
    }

    /// A slot, after waiting in line at most `wait`; `None` when the line is
    /// full or the wait ran out.
    #[cfg(test)]
    async fn acquire(&self, wait: Duration) -> Option<(SemaphorePermit<'_>, SemaphorePermit<'_>)> {
        let admitted = self.admit()?;
        let slot = self.slot(Instant::now() + wait).await?;
        Some((admitted, slot))
    }
}

fn busy_response(message: &'static str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, HeaderValue::from_static("1"))],
        message,
    )
        .into_response()
}

fn cached_response((status, content_type, body): Converted) -> Response {
    build_response(
        StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
        &content_type,
        body,
    )
}

pub async fn convert(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(p): Query<ConvertParams>,
) -> Response {
    let output = p.width.map_or(Output::Original, Output::Thumbnail);
    serve(&state, &headers, p.url, output).await
}

pub async fn native(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(p): Query<ConvertParams>,
) -> Response {
    let output = match p.width {
        Some(width) => Output::Thumbnail(width),
        None if crate::explore::node_assets::is_event_poster_url(
            &p.url,
            state.convert_sources.own_url.as_ref(),
        ) =>
        {
            Output::EventPoster
        }
        None => Output::Original,
    };
    serve(&state, &headers, p.url, output).await
}

#[derive(Clone, Copy)]
enum Output {
    Original,
    Thumbnail(u32),
    EventPoster,
}

/// A request's turn.
#[derive(Clone)]
struct Turn {
    /// Until when it waits, for everything it waits for. The time a thumbnail's source takes to
    /// answer is added.
    until: Instant,
    /// Its slot of its client, held until a relayed original is sent.
    _client: Option<Arc<OwnedSemaphorePermit>>,
}

/// The client an original is counted for; `None` when the address names no single client, as
/// that of a proxy the node does not trust.
fn client_of(headers: &HeaderMap) -> Option<String> {
    let ip = client_ip::client_ip(headers);
    let single = ip.parse().is_ok_and(|ip| !client_ip::is_internal(ip));
    single.then(|| client_ip::source_key(&ip))
}

/// Why a fetch left nothing to memoize, for every request that waited on it.
#[derive(Clone)]
enum Unkept {
    /// Each answers the same.
    Refused(axum::http::Response<Bytes>),
    /// The fetching request had no time left to wait; one that has some fetches again.
    Late(axum::http::Response<Bytes>),
    /// Each is sent its own.
    TooLarge,
}

/// A refusal's body is a short text already in memory.
async fn refused(refusal: Response) -> axum::http::Response<Bytes> {
    let (parts, body) = refusal.into_parts();
    let body = axum::body::to_bytes(body, TYPE_BYTES)
        .await
        .unwrap_or_default();
    axum::http::Response::from_parts(parts, body)
}

async fn serve(state: &SharedState, headers: &HeaderMap, url: String, output: Output) -> Response {
    if let Output::Thumbnail(width) = output
        && !crate::content::entity_thumbnail::valid_width(width)
    {
        return (
            StatusCode::BAD_REQUEST,
            "width must be 80, 160, 320, 640 or 960",
        )
            .into_response();
    }
    let source = match reqwest::Url::parse(&url) {
        Ok(mut u) if matches!(u.scheme(), "http" | "https") => {
            u.set_fragment(None);
            u
        }
        _ => return (StatusCode::BAD_REQUEST, "url must be http(s)").into_response(),
    };
    let source = match state.convert_sources.own_content_hash(&source) {
        Some(hash) => Source::Own(hash),
        None if state.convert_sources.remote => Source::Remote {
            hash: ConvertSources::content_hash(&source),
            url: source,
        },
        None => {
            return (
                StatusCode::FORBIDDEN,
                "this node converts only its own /content/contents/ files",
            )
                .into_response();
        }
    };
    let hash = match &source {
        Source::Own(hash) => Some(hash.as_str()),
        Source::Remote { hash, .. } => hash.as_deref(),
    };
    if let (Some(hash), Some(storage)) = (hash, state.convert_sources.storage.as_ref()) {
        match storage.denylist().contains_authoritative(hash).await {
            Ok(true) => return (StatusCode::NOT_FOUND, "not found").into_response(),
            Err(_) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    [(header::CACHE_CONTROL, "no-store")],
                    "content authority temporarily unavailable",
                )
                    .into_response();
            }
            Ok(false) => {}
        }
    }
    let name = match &source {
        Source::Own(hash) => hash.as_str(),
        Source::Remote { url, .. } => url.as_str(),
    };
    let key = match output {
        Output::Original => name.to_string(),
        Output::Thumbnail(width) => format!("thumbnail:{width}:{name}"),
        Output::EventPoster => format!("event-poster:{name}"),
    };
    if let Some(hit) = state.convert_cache.get_fresh(&key) {
        return cached_response(hit);
    }
    let until = Instant::now() + THUMBNAIL_WAIT;
    let client = match (&source, output) {
        (Source::Remote { .. }, Output::Original) => client_of(headers),
        _ => None,
    };
    // Before the shared fetch: a client that waits for its own slots holds up no other.
    let client = match client {
        Some(client) => match reserve(&state.originals.clients.of(client), 1, until).await {
            Ok(slot) => Some(Arc::new(slot)),
            Err(busy) => return busy,
        },
        None => None,
    };
    let turn = Turn {
        until,
        _client: client,
    };
    let mut sent = None;
    let shared = loop {
        let (sent, source, turn) = (&mut sent, source.clone(), turn.clone());
        let fetch = async move || match fetch_and_convert(state, source, output, turn).await {
            Ok(Answer::Kept(converted)) => Ok(converted),
            Ok(Answer::Sent(response)) => {
                *sent = Some(response);
                Err(Unkept::TooLarge)
            }
            Err(refusal) => {
                let late = refusal.extensions().get::<OutOfTime>().is_some();
                let refusal = refused(refusal).await;
                Err(if late {
                    Unkept::Late(refusal)
                } else {
                    Unkept::Refused(refusal)
                })
            }
        };
        let key = key.clone();
        let shared = state.convert_cache.get_or_fetch_shared(key, fetch).await;
        // Ends: whoever fetched is out of time and leaves.
        if !matches!(shared, Err(Unkept::Late(_))) || Instant::now() >= until {
            break shared;
        }
    };
    match (shared, sent) {
        (Ok(hit), _) => cached_response(hit),
        (Err(Unkept::Refused(refusal) | Unkept::Late(refusal)), _) => refusal.map(Body::from),
        (Err(Unkept::TooLarge), Some(response)) => response,
        (Err(Unkept::TooLarge), None) => {
            match fetch_and_convert(state, source, output, turn).await {
                Ok(Answer::Kept(converted)) => cached_response(converted),
                Ok(Answer::Sent(response)) | Err(response) => response,
            }
        }
    }
}

#[derive(Clone)]
enum Source {
    /// A blob of this node's store.
    Own(String),
    /// A public URL; `hash` when it names a content file.
    Remote {
        url: reqwest::Url,
        hash: Option<String>,
    },
}

/// A successful answer.
enum Answer {
    /// Small enough to memoize.
    Kept(Converted),
    Sent(Response),
}

async fn fetch_and_convert(
    state: &super::MediaState,
    source: Source,
    output: Output,
    turn: Turn,
) -> Result<Answer, Response> {
    // A thumbnail waits for a read-through fill or a rate-limited source with only a place in
    // line; it takes a slot (the memory bound) when the source's bytes are read, until the render.
    let slots = match output {
        Output::Original => None,
        Output::Thumbnail(_) | Output::EventPoster => Some(&state.convert_slots),
    };
    let _line = match slots {
        Some(slots) => Some(
            slots
                .admit()
                .ok_or_else(|| busy_response(THUMBNAILS_BUSY))?,
        ),
        None => None,
    };
    let max_bytes = if slots.is_some() {
        MAX_THUMBNAIL_SOURCE_BYTES
    } else {
        MAX_BODY_BYTES
    };
    let asked = Instant::now();
    let ready = match source {
        Source::Own(hash) => {
            let opened = open_stored(state, &hash, max_bytes)
                .await?
                .ok_or_else(|| (StatusCode::NOT_FOUND, "not found").into_response())?;
            Ready::Stored(hash, opened)
        }
        Source::Remote { url, hash } => {
            let stored = match hash {
                Some(hash) => open_stored(state, &hash, max_bytes)
                    .await?
                    .map(|opened| Ready::Stored(hash, opened)),
                None => None,
            };
            match stored {
                Some(stored) => stored,
                None => Ready::Remote(send_remote(state, url).await?),
            }
        }
    };
    let Some(slots) = slots else {
        return original(state, ready, turn).await;
    };
    let _slot = slots
        .slot(turn.until + asked.elapsed())
        .await
        .ok_or_else(|| out_of_time(THUMBNAILS_BUSY))?;
    let (status, content_type, body) = read_whole(ready, max_bytes).await?;
    let rendered = match output {
        Output::Thumbnail(_) if content_type.starts_with("video/") => {
            return Err((
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "video resizing is not supported",
            )
                .into_response());
        }
        Output::Thumbnail(width) => crate::content::entity_thumbnail::render(body, width).await,
        Output::EventPoster if matches!(content_type.as_str(), "image/webp" | "image/gif") => {
            crate::content::entity_thumbnail::render_event_poster(body).await
        }
        Output::EventPoster
            if content_type.starts_with("image/")
                && !matches!(content_type.as_str(), "image/jpeg" | "image/png") =>
        {
            return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
        }
        _ => return Ok(answer(status, &content_type, body)),
    };
    let (kind, bytes) =
        rendered.map_err(|message| (StatusCode::UNPROCESSABLE_ENTITY, message).into_response())?;
    Ok(answer(status, kind, bytes))
}

/// A source whose bytes are next to be read.
enum Ready {
    /// A blob of this node's store, under its hash.
    Stored(String, crate::storage::OpenedContent),
    Remote(reqwest::Response),
}

async fn read_whole(
    ready: Ready,
    max_bytes: usize,
) -> Result<(StatusCode, String, Bytes), Response> {
    match ready {
        Ready::Stored(_, opened) => read_stored(opened).await,
        Ready::Remote(upstream) => read_remote(upstream, max_bytes).await,
    }
}

/// Marks the busy answer of a request that has no time left to wait.
#[derive(Clone)]
struct OutOfTime;

fn out_of_time(message: &'static str) -> Response {
    let mut busy = busy_response(message);
    busy.extensions_mut().insert(OutOfTime);
    busy
}

/// `permits` of `slots`, or the busy answer, marked [`OutOfTime`], once `until` has passed.
async fn reserve(
    slots: &Arc<Semaphore>,
    permits: u32,
    until: Instant,
) -> Result<OwnedSemaphorePermit, Response> {
    match timeout_at(until, slots.clone().acquire_many_owned(permits)).await {
        Ok(Ok(permit)) => Ok(permit),
        _ => Err(out_of_time(ORIGINALS_BUSY)),
    }
}

/// `size` in whole MiB.
fn mib(size: u64) -> u32 {
    u32::try_from(size.div_ceil(1024 * 1024)).unwrap_or(u32::MAX)
}

/// A source answered as it is.
async fn original(state: &super::MediaState, ready: Ready, turn: Turn) -> Result<Answer, Response> {
    const SMALL: u64 = CONVERT_CACHE_MAX_BODY as u64;
    let limits = &state.originals;
    let (status, content_type, body) = match ready {
        Ready::Stored(hash, opened) if opened.size > SMALL => {
            return send_stored(state, &hash, opened).await.map(Answer::Sent);
        }
        Ready::Stored(_, opened) => {
            let _memory = reserve(&limits.stored, mib(opened.size), turn.until).await?;
            read_stored(opened).await?
        }
        Ready::Remote(upstream) => match upstream.content_length() {
            Some(size) if size <= SMALL => {
                let _memory = reserve(&limits.remote, mib(size), turn.until).await?;
                read_remote(upstream, CONVERT_CACHE_MAX_BODY).await?
            }
            size => return relay(limits, upstream, size, turn).await,
        },
    };
    Ok(answer(status, &content_type, body))
}

/// A remote original over [`CONVERT_CACHE_MAX_BODY`], or of an unstated `size`. A task passes
/// it on part by part: the server stops asking for a body its client does not read, so only a
/// task of its own can end it and free its slot. One that turns out small is answered whole.
async fn relay(
    limits: &OriginalLimits,
    upstream: reqwest::Response,
    size: Option<u64>,
    turn: Turn,
) -> Result<Answer, Response> {
    if size.is_some_and(|size| size > MAX_BODY_BYTES as u64) {
        return Err(source_too_large());
    }
    let (wanted, slots, permits) = match size {
        Some(_) => (TYPE_BYTES, &limits.relays, 1),
        None => {
            let wanted = CONVERT_CACHE_MAX_BODY + 1;
            (wanted, &limits.remote, mib(wanted as u64))
        }
    };
    let mut slot = reserve(slots, permits, turn.until).await?;
    let mut rest = upstream.bytes_stream();
    let mut start = Vec::new();
    let read_start = async {
        while start.len() < wanted {
            match rest.next().await {
                Some(Ok(part)) => start.extend_from_slice(&part),
                Some(Err(error)) => return Err(source_failed(error.without_url())),
                None => return Ok(true),
            }
        }
        Ok(false)
    };
    let read = timeout(SOURCE_READ, read_start).await;
    let whole = match read {
        Ok(whole) => whole?,
        Err(_) if start.len() < TYPE_BYTES => return Err(source_too_slow()),
        Err(_) => false,
    };
    let content_type = media_content_type(&start)?;
    if whole {
        return Ok(answer(StatusCode::OK, &content_type, start.into()));
    }
    if size.is_none() {
        // Not waited for: the wait would hold memory that small originals need.
        let relay = limits.relays.clone().try_acquire_owned();
        slot = relay.map_err(|_| busy_response(ORIGINALS_BUSY))?;
    }

    // Copied, so that a part still being written does not keep the others in memory.
    let parts: Vec<_> = start
        .chunks(TYPE_BYTES)
        .map(|part| Ok(Bytes::copy_from_slice(part)))
        .collect();
    drop(start);
    let mut parts = stream::iter(parts).chain(rest);
    let (tx, rx) = mpsc::channel(1);
    crate::shared::task::spawn(async move {
        let _held = (slot, turn);
        let started = Instant::now();
        let mut left = MAX_BODY_BYTES;
        // Sends the next part, or `None` after the last. Tells whether there are more, and the
        // bytes sent so far.
        let mut step = async || {
            let part = parts.next().await.transpose().ok()?;
            left = left.checked_sub(part.as_ref().map_or(0, Bytes::len))?;
            let more = part.is_some();
            tx.send(part).await.ok()?;
            Some((more, MAX_BODY_BYTES - left))
        };
        let send = async {
            let mut due = started + RELAY_STEP;
            while let Ok(Some((true, passed))) = timeout_at(due, step()).await {
                let earned = Duration::from_secs(passed as u64) / RELAY_RATE;
                due = (Instant::now() + RELAY_STEP).min(started + RELAY_STEP + earned);
            }
        };
        tokio::select! {
            () = tx.closed() => {}
            _ = timeout(RELAY_TIME, send) => {}
        }
    });
    let body = stream::try_unfold(rx, |mut rx| async move {
        match rx.recv().await {
            Some(part) => Ok(part.map(|part| (part, rx))),
            // Without the end mark: a body that was cut must not look whole.
            None => Err(std::io::Error::other("the original was cut")),
        }
    });
    let mut response = build_response(StatusCode::OK, &content_type, Body::from_stream(body));
    if let Some(size) = size {
        response
            .headers_mut()
            .insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    }
    Ok(Answer::Sent(response))
}

/// A stored file sent as it is read, once its first bytes name its type.
async fn send_stored(
    state: &super::MediaState,
    hash: &str,
    mut opened: crate::storage::OpenedContent,
) -> Result<Response, Response> {
    let not_found = || (StatusCode::NOT_FOUND, "not found").into_response();
    let size = opened.size;
    let start = opened
        .read_range(0, TYPE_BYTES as u64 - 1)
        .await
        .map_err(|_| not_found())?;
    let content_type = media_content_type(&start)?;
    let storage = state.convert_sources.storage.as_ref();
    let storage = storage.ok_or_else(not_found)?;
    let body = state
        .handoff_pins
        .body(&state.pool, storage, hash, opened, start, None)
        .await;
    match body {
        Ok(Served::Body(body)) => {
            let mut response = build_response(StatusCode::OK, &content_type, body);
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, HeaderValue::from(size));
            Ok(response)
        }
        Ok(Served::Gone) => Err(not_found()),
        Err(error) => {
            tracing::warn!(hash, %error, "no stream pin; the file is not served");
            Err(busy_response(ORIGINALS_BUSY))
        }
    }
}

/// A content file from this node's store, filled through read-through first
/// when the store lacks it; `None` when neither holds it.
async fn open_stored(
    state: &super::MediaState,
    hash: &str,
    max_bytes: usize,
) -> Result<Option<crate::storage::OpenedContent>, Response> {
    let sources = &state.convert_sources;
    let Some(storage) = sources.storage.as_ref() else {
        return Ok(None);
    };
    let checked = match storage.check(hash).await {
        Ok(Some(checked)) => checked,
        Ok(None) => return Err((StatusCode::NOT_FOUND, "not found").into_response()),
        Err(crate::storage::StorageError::Authority(_)) => {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::CACHE_CONTROL, "no-store")],
                "content authority temporarily unavailable",
            )
                .into_response());
        }
        Err(_) => return Ok(None),
    };
    let mut opened = checked.open().await.ok().flatten();
    if opened.is_none()
        && let Some(read_through) = &sources.read_through
        && read_through.fill_checked(&checked).await
    {
        opened = checked.open().await.ok().flatten();
    }
    let Some(opened) = opened else {
        return Ok(None);
    };
    if opened.size > max_bytes as u64 {
        return Err(source_too_large());
    }
    Ok(Some(opened))
}

async fn read_stored(
    mut opened: crate::storage::OpenedContent,
) -> Result<(StatusCode, String, Bytes), Response> {
    let body = opened
        .read_range(0, opened.size.saturating_sub(1))
        .await
        .map_err(|_| (StatusCode::NOT_FOUND, "not found").into_response())?;
    let content_type = media_content_type(&body)?;
    Ok((StatusCode::OK, content_type, body))
}

fn source_too_large() -> Response {
    (StatusCode::PAYLOAD_TOO_LARGE, "source too large").into_response()
}

fn source_too_slow() -> Response {
    (StatusCode::GATEWAY_TIMEOUT, "source too slow").into_response()
}

fn source_failed(error: impl std::fmt::Display) -> Response {
    let error = error.to_string().replace(char::is_control, " ");
    let message = format!("upstream read failed: {error}");
    (StatusCode::BAD_GATEWAY, message).into_response()
}

/// The source's successful answer, its body not yet read: a 429 or 503 is
/// asked again ([`UPSTREAM_RETRIES`]).
async fn send_remote(
    state: &super::MediaState,
    source: reqwest::Url,
) -> Result<reqwest::Response, Response> {
    let mut retries = UPSTREAM_RETRIES.iter();
    let upstream = loop {
        let sent = timeout(SOURCE_READ, state.http.get(source.clone()).send());
        let upstream = match sent.await.map_err(|_| source_too_slow())? {
            Ok(resp) => resp,
            // The caller gets one answer for both.
            Err(crate::http::SendError::Refused(_) | crate::http::SendError::Unresolved(_)) => {
                return Err(
                    (StatusCode::FORBIDDEN, "url host is not publicly routable").into_response()
                );
            }
            Err(e) => {
                return Err((
                    StatusCode::BAD_GATEWAY,
                    format!("upstream fetch failed: {e}"),
                )
                    .into_response());
            }
        };
        match retries
            .next()
            .and_then(|ladder| upstream_retry(&upstream, *ladder))
        {
            Some(wait) => tokio::time::sleep(wait).await,
            None => break upstream,
        }
    };
    if upstream.status().is_redirection() {
        return Err((StatusCode::BAD_GATEWAY, "too many redirects").into_response());
    }
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if status == StatusCode::PARTIAL_CONTENT {
        return Err((
            StatusCode::BAD_GATEWAY,
            "upstream returned unsolicited partial content",
        )
            .into_response());
    }
    if !status.is_success() {
        return Err((status, "upstream media request failed").into_response());
    }
    Ok(upstream)
}

async fn read_remote(
    upstream: reqwest::Response,
    max_bytes: usize,
) -> Result<(StatusCode, String, Bytes), Response> {
    let body = match timeout(SOURCE_READ, read_body_capped(upstream, max_bytes)).await {
        Ok(Ok(body)) => Bytes::from(body),
        Ok(Err(e)) if e.downcast_ref::<reqwest::Error>().is_some() => return Err(source_failed(e)),
        Ok(Err(_)) => return Err(source_too_large()),
        Err(_) => return Err(source_too_slow()),
    };
    let content_type = media_content_type(&body)?;
    Ok((StatusCode::OK, content_type, body))
}

/// The waits before each retry of a source that answered 429 or 503: peers
/// limit how fast one address may ask for files their cache lacks, and a
/// page's burst outruns that limit by a second or two.
const UPSTREAM_RETRIES: [Duration; 3] = [
    Duration::from_millis(500),
    Duration::from_secs(1),
    Duration::from_secs(2),
];
/// A `Retry-After` past this is a ban, not a burst: its answer stands.
const UPSTREAM_MAX_RETRY_AFTER: Duration = Duration::from_secs(3);

/// How long to wait before asking again, when the answer is worth retrying.
fn upstream_retry(upstream: &reqwest::Response, ladder: Duration) -> Option<Duration> {
    if !matches!(upstream.status().as_u16(), 429 | 503) {
        return None;
    }
    let after = upstream
        .headers()
        .get(header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(crate::http::parse_retry_after);
    match after {
        Some(after) if after > UPSTREAM_MAX_RETRY_AFTER => None,
        Some(after) => Some(after.max(ladder)),
        None => Some(ladder),
    }
}

fn answer(status: StatusCode, content_type: &str, body: Bytes) -> Answer {
    if body.len() > CONVERT_CACHE_MAX_BODY {
        Answer::Sent(build_response(status, content_type, body))
    } else {
        Answer::Kept((status.as_u16(), content_type.to_string(), body))
    }
}

#[path = "convert"]
#[allow(clippy::indexing_slicing, clippy::expect_used, reason = "test support")]
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_thumbnail_request_waits_in_line_for_a_busy_slot() {
        let slots = Arc::new(Slots::new(1, 1));
        let held = slots.acquire(Duration::ZERO).await.unwrap();
        let waiter = tokio::spawn({
            let slots = slots.clone();
            async move { slots.acquire(Duration::from_secs(30)).await.is_some() }
        });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        drop(held);
        assert!(waiter.await.unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn past_the_line_or_the_wait_a_request_gets_a_retryable_busy_answer() {
        let slots = Arc::new(Slots::new(1, 1));
        let _held = slots.acquire(Duration::ZERO).await.unwrap();
        let queued = tokio::spawn({
            let slots = slots.clone();
            async move { slots.acquire(Duration::from_millis(20)).await.is_some() }
        });
        tokio::task::yield_now().await;
        assert!(
            slots.acquire(Duration::from_secs(30)).await.is_none(),
            "the line is full: refused at once"
        );
        assert!(!queued.await.unwrap(), "the wait ran out");
        let response = busy_response(THUMBNAILS_BUSY);
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    }

    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Router;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    use crate::media::backend::Backend;
    use crate::media::{BackendKind, ConvertSources, MediaState, Settings, router};

    fn lazy_pool() -> sqlx::PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(300))
            .connect_lazy("postgres://nobody@127.0.0.1:1/nowhere")
            .unwrap()
    }

    fn app(http: crate::http::Outbound) -> Router {
        app_reading(
            http,
            ConvertSources {
                remote: true,
                ..ConvertSources::default()
            },
        )
    }

    fn app_reading(http: crate::http::Outbound, sources: ConvertSources) -> Router {
        app_with(http, sources, THUMBNAIL_SLOTS, THUMBNAIL_QUEUE)
    }

    fn app_with(
        http: crate::http::Outbound,
        sources: ConvertSources,
        slots: usize,
        queue: usize,
    ) -> Router {
        let settings = Settings::for_tests(BackendKind::Disabled);
        let backend = Backend::build(&settings, reqwest::Client::new());
        router(Arc::new(
            MediaState::with_backend(lazy_pool(), settings, backend)
                .with_http(http)
                .with_convert_sources(sources)
                .with_convert_slots(slots, queue),
        ))
    }

    fn png(width: u32, height: u32) -> Bytes {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(width, height, image::Rgb([200, 10, 10]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        Bytes::from(png.into_inner())
    }

    fn ftyp(major: &[u8; 4], compatible: &[[u8; 4]]) -> Vec<u8> {
        let mut body = ((16 + compatible.len() * 4) as u32).to_be_bytes().to_vec();
        body.extend_from_slice(b"ftyp");
        body.extend_from_slice(major);
        body.extend_from_slice(&[0; 4]);
        for brand in compatible {
            body.extend_from_slice(brand);
        }
        body
    }

    fn video(format: &str) -> Bytes {
        match format {
            "mp4" => Bytes::from(ftyp(b"mp42", &[*b"isom"])),
            "webm" => {
                Bytes::from_static(b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff")
            }
            _ => unreachable!(),
        }
    }

    fn large_video() -> Bytes {
        let mut file = video("mp4").to_vec();
        file.resize(CONVERT_CACHE_MAX_BODY + 1, 7);
        file.into()
    }

    /// `parts` parts of 64 KiB.
    fn long_video(parts: usize) -> Body {
        let mut part = video("mp4").to_vec();
        part.resize(TYPE_BYTES, 7);
        let part = Bytes::from(part);
        let parts = stream::repeat_with(move || Ok::<_, std::io::Error>(part.clone())).take(parts);
        Body::from_stream(parts)
    }

    /// Two parts of 64 KiB, then nothing.
    fn paused() -> impl futures::Stream<Item = Result<Bytes, axum::Error>> {
        let start = long_video(2).into_data_stream();
        start.chain(stream::pending())
    }

    fn stalled() -> Body {
        let start = stream::iter([Ok::<_, std::io::Error>(video("mp4"))]);
        Body::from_stream(start.chain(stream::pending()))
    }

    /// A loopback source: `/img.png` and `/content/contents/{cid}` a 400x200
    /// PNG (the latter after 50 ms, as a peer across the network), `/large/{n}`
    /// a video over 2 MiB, `/unsized/{n}` the same without a length, `/full` and
    /// `/full-unsized` one of 64 MiB, `/endless` one that goes on, `/stalled` and `/stalled-unsized` ones that stop after
    /// their first bytes, `/paused-unsized` one that stops after 128 KiB, `/unsized.png` the PNG
    /// without a length, `/silent` one that
    /// never answers, `/missing` 404, `/unsized-missing` the same without a length; counts
    /// hits.
    async fn source() -> (String, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let png = png(400, 200);
        let counter = hits.clone();
        let slow = (png.clone(), hits.clone());
        let mislabeled_png = png.clone();
        let mislabeled_hits = hits.clone();
        let video_hits = hits.clone();
        let status_png = png.clone();
        let unsized_png = png.clone();
        let silent_hits = hits.clone();
        let unsized_hits = hits.clone();
        let stub = Router::new()
            .route(
                "/video/{format}",
                axum::routing::get(
                    move |axum::extract::Path(format): axum::extract::Path<String>| {
                        video_hits.fetch_add(1, Ordering::SeqCst);
                        async move { ([(header::CONTENT_TYPE, "text/html")], video(&format)) }
                    },
                ),
            )
            .route(
                "/status/{code}",
                axum::routing::get(move |axum::extract::Path(code): axum::extract::Path<u16>| {
                    let png = status_png.clone();
                    async move {
                        (
                            StatusCode::from_u16(code).unwrap(),
                            [(header::CONTENT_TYPE, "text/html")],
                            png,
                        )
                    }
                }),
            )
            .route(
                "/html",
                axum::routing::get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/html")],
                        "<script>alert(1)</script>",
                    )
                }),
            )
            .route(
                "/claimed-image",
                axum::routing::get(|| async {
                    (
                        [(header::CONTENT_TYPE, "image/png")],
                        "<script>alert(1)</script>",
                    )
                }),
            )
            .route(
                "/mislabeled.png",
                axum::routing::get(move || {
                    let png = mislabeled_png.clone();
                    mislabeled_hits.fetch_add(1, Ordering::SeqCst);
                    async move { ([(header::CONTENT_TYPE, "text/html")], png) }
                }),
            )
            .route(
                "/missing.html",
                axum::routing::get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        [(header::CONTENT_TYPE, "text/html")],
                        "<script>alert(1)</script>",
                    )
                }),
            )
            .route(
                "/img.png",
                axum::routing::get(move || {
                    let png = png.clone();
                    let counter = counter.clone();
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        ([(header::CONTENT_TYPE, "image/png")], png)
                    }
                }),
            )
            .route(
                "/content/contents/{cid}",
                axum::routing::get(move || {
                    let (png, counter) = slow.clone();
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        ([(header::CONTENT_TYPE, "image/png")], png)
                    }
                }),
            )
            .route(
                "/unsized/{n}",
                axum::routing::get(move || {
                    unsized_hits.fetch_add(1, Ordering::SeqCst);
                    let file = Ok::<_, std::io::Error>(large_video());
                    async { Body::from_stream(stream::iter([file])) }
                }),
            )
            .route("/large/{n}", axum::routing::get(|| async { large_video() }))
            .route(
                "/full",
                axum::routing::get(|| async {
                    let size = HeaderValue::from(MAX_BODY_BYTES);
                    ([(header::CONTENT_LENGTH, size)], long_video(1024))
                }),
            )
            .route(
                "/full-unsized",
                axum::routing::get(|| async { long_video(1024) }),
            )
            .route(
                "/endless",
                axum::routing::get(|| async { long_video(usize::MAX) }),
            )
            .route(
                "/stalled",
                axum::routing::get(|| async { ([(header::CONTENT_LENGTH, "1000")], stalled()) }),
            )
            .route(
                "/stalled-unsized",
                axum::routing::get(|| async { stalled() }),
            )
            .route(
                "/paused-unsized",
                axum::routing::get(|| async { Body::from_stream(paused()) }),
            )
            .route(
                "/unsized.png",
                axum::routing::get(move || async move {
                    Body::from_stream(stream::iter([Ok::<_, std::io::Error>(unsized_png)]))
                }),
            )
            .route(
                "/silent",
                axum::routing::get(move || {
                    silent_hits.fetch_add(1, Ordering::SeqCst);
                    std::future::pending::<StatusCode>()
                }),
            )
            .route(
                "/unsized-missing",
                axum::routing::get(|| async {
                    let gone = futures::stream::iter([Ok::<_, std::io::Error>("nope")]);
                    (StatusCode::NOT_FOUND, Body::from_stream(gone))
                }),
            )
            .route(
                "/missing",
                axum::routing::get(|| async { (StatusCode::NOT_FOUND, "nope") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
        (format!("http://{addr}"), hits)
    }

    async fn request(app: &Router, method: &str, uri: &str) -> (StatusCode, HeaderMap, Bytes) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        assert_eq!(
            headers[header::CONTENT_SECURITY_POLICY],
            "sandbox; default-src 'none'"
        );
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        if !status.is_success() {
            assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        }
        (
            status,
            headers,
            axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
    }

    async fn get(app: &Router, uri: &str) -> (StatusCode, HeaderMap, Bytes) {
        request(app, "GET", uri).await
    }

    fn q(url: &str) -> String {
        url::form_urlencoded::byte_serialize(url.as_bytes()).collect()
    }

    #[tokio::test]
    async fn a_source_is_proxied_resized_memoized_and_its_errors_sanitized() {
        let (base, hits) = source().await;
        let app = app(crate::http::Outbound::for_tests());

        let (status, _, body) = get(&app, "/convert?url=ftp%3A%2F%2Fexample.org%2Fx").await;
        assert_eq!(
            (status, &body[..]),
            (StatusCode::BAD_REQUEST, &b"url must be http(s)"[..])
        );
        let (status, _, _) = get(
            &app,
            &format!("/convert?width=81&url={}", q(&format!("{base}/img.png"))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, headers, body) = get(
            &app,
            &format!("/media/convert?url={}", q(&format!("{base}/img.png"))),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/png");
        assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=86400");
        assert!(body.starts_with(b"\x89PNG"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let thumb = format!("/convert?width=80&url={}", q(&format!("{base}/img.png")));
        let (status, headers, body) = get(&app, &thumb).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/jpeg");
        let decoded = image::load_from_memory(&body).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (80, 40));
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        let (status, _, again) = get(&app, &thumb).await;
        assert_eq!((status, again), (StatusCode::OK, body));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "the second call is served from the memo"
        );

        let missing = format!("/convert?url={}", q(&format!("{base}/missing")));
        let (status, _, body) = get(&app, &missing).await;
        assert_eq!(
            (status, &body[..]),
            (StatusCode::NOT_FOUND, &b"upstream media request failed"[..])
        );
    }

    #[tokio::test]
    async fn remote_sources_are_classified_by_bytes_and_error_bodies_are_not_forwarded() {
        let (base, hits) = source().await;
        let app = app(crate::http::Outbound::for_tests());
        for route in ["/convert", "/media/convert"] {
            for width in ["", "&width=80"] {
                for path in ["html", "claimed-image"] {
                    let uri = format!("{route}?url={}{width}", q(&format!("{base}/{path}")));
                    let (status, _, body) = get(&app, &uri).await;
                    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
                    assert!(body.is_empty());
                }
                let uri = format!("{route}?url={}{width}", q(&format!("{base}/missing.html")));
                let (status, headers, body) = get(&app, &uri).await;
                assert_eq!(status, StatusCode::NOT_FOUND);
                assert_eq!(headers[header::CONTENT_TYPE], "text/plain; charset=utf-8");
                assert_eq!(&body[..], b"upstream media request failed");
            }
            let uri = format!("{route}?url={}", q(&format!("{base}/mislabeled.png")));
            for _ in 0..2 {
                let (status, headers, body) = get(&app, &uri).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(headers[header::CONTENT_TYPE], "image/png");
                assert!(body.starts_with(b"\x89PNG"));
            }
            assert_eq!(
                hits.load(Ordering::SeqCst),
                1,
                "both aliases share the cached image"
            );
            assert_eq!(get(&app, route).await.0, StatusCode::BAD_REQUEST);
            let (status, headers, body) = get(&app, &format!("{route}?url=%00")).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(headers[header::CONTENT_TYPE], "application/json");
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                serde_json::json!({"error": "request path or query contains a NUL byte"})
            );
            assert_eq!(
                get(
                    &app,
                    &format!("{route}?url=https://example.org&width=invalid")
                )
                .await
                .0,
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[tokio::test]
    async fn converter_preflights_are_sandboxed_without_changing_translation() {
        let app = app(crate::http::Outbound::for_tests());
        for route in ["/convert", "/media/convert", "/translate"] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("OPTIONS")
                        .uri(route)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert_eq!(
                response.headers().get(header::CONTENT_SECURITY_POLICY),
                (route != "/translate")
                    .then_some(&HeaderValue::from_static("sandbox; default-src 'none'"))
            );
        }
        let response = app
            .oneshot(
                Request::post("/translate?text=%00")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert!(
            !response
                .headers()
                .contains_key(header::CONTENT_SECURITY_POLICY)
        );
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"error": "request path or query contains a NUL byte"})
        );
    }

    #[tokio::test]
    async fn video_get_and_head_detect_bytes_share_cache_and_refuse_resizing() {
        let (base, hits) = source().await;
        for route in ["/convert", "/media/convert"] {
            let app = app(crate::http::Outbound::for_tests());
            for format in ["mp4", "webm"] {
                let before = hits.load(Ordering::SeqCst);
                let uri = format!("{route}?url={}", q(&format!("{base}/video/{format}")));
                for method in ["HEAD", "GET", "HEAD", "GET"] {
                    let (status, headers, body) = request(&app, method, &uri).await;
                    assert_eq!(status, StatusCode::OK);
                    assert_eq!(headers[header::CONTENT_TYPE], format!("video/{format}"));
                    assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=86400");
                    if method == "HEAD" {
                        assert!(body.is_empty());
                    } else {
                        assert_eq!(body, video(format));
                    }
                }
                assert_eq!(hits.load(Ordering::SeqCst), before + 1);
                let (status, _, body) = get(&app, &format!("{uri}&width=80")).await;
                assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
                assert_eq!(&body[..], b"video resizing is not supported");
                let (status, _, body) = request(&app, "HEAD", &format!("{uri}&width=80")).await;
                assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
                assert!(body.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn full_media_is_normalized_and_unsolicited_partial_media_is_rejected() {
        let (base, _) = source().await;
        let app = app(crate::http::Outbound::for_tests());
        for route in ["/convert", "/media/convert"] {
            for width in ["", "&width=80"] {
                let uri = format!("{route}?url={}{width}", q(&format!("{base}/status/203")));
                assert_eq!(get(&app, &uri).await.0, StatusCode::OK);
                let uri = format!("{route}?url={}{width}", q(&format!("{base}/status/206")));
                let (status, headers, body) = get(&app, &uri).await;
                assert_eq!(status, StatusCode::BAD_GATEWAY);
                assert_eq!(headers[header::CONTENT_TYPE], "text/plain; charset=utf-8");
                assert_eq!(&body[..], b"upstream returned unsolicited partial content");
            }
        }
    }

    #[test]
    fn media_signatures_are_allowlisted_and_container_headers_are_checked() {
        for (body, expected) in [
            (&b"\x89PNG\r\n\x1a\n"[..], "image/png"),
            (&b"\xff\xd8\xff"[..], "image/jpeg"),
            (&b"GIF89a"[..], "image/gif"),
            (&b"RIFF\x04\0\0\0WEBP"[..], "image/webp"),
        ] {
            assert_eq!(media_content_type(body).unwrap(), expected);
        }
        assert_eq!(
            media_content_type(&ftyp(b"avif", &[*b"mif1"])).unwrap(),
            "image/avif"
        );
        assert!(!is_mp4(&ftyp(b"avif", &[*b"mp42"])));
        assert!(!is_mp4(&ftyp(b"isom", &[*b"avif"])));
        assert!(is_mp4(&ftyp(b"zzzz", &[*b"mp42"])));
        let mut minor_is_not_a_brand = ftyp(b"zzzz", &[]);
        minor_is_not_a_brand[12..16].copy_from_slice(b"mp42");
        assert!(!is_mp4(&minor_is_not_a_brand));
        for body in [
            &b"P1\n<html><script>alert(1)</script>"[..],
            &b"P1\n1 1\n0\n"[..],
            &b"II*\0"[..],
        ] {
            assert!(media_content_type(body).is_err());
        }
        let mp4 = video("mp4");
        for length in 0..mp4.len() {
            assert!(!is_mp4(&mp4[..length]));
        }
        for size in [0_u32, 8, 15, 17, u32::MAX] {
            let mut invalid = mp4.to_vec();
            invalid[..4].copy_from_slice(&size.to_be_bytes());
            assert!(!is_mp4(&invalid));
        }
        let mut extended = [
            1_u32.to_be_bytes().as_slice(),
            b"ftyp",
            &24_u64.to_be_bytes(),
            b"mp42",
            &[0; 4],
        ]
        .concat();
        assert!(is_mp4(&extended));
        extended[8..16].copy_from_slice(&u64::MAX.to_be_bytes());
        assert!(!is_mp4(&extended));
        let webm = video("webm");
        for length in 0..12 {
            assert!(!is_webm(&webm[..length]));
        }
        assert!(is_webm(&webm));
        assert!(!is_webm(b"\x1a\x45\xdf\xa3\x8b\x42\x82\x88matroska"));
        assert!(!is_webm(b"\x1a\x45\xdf\xa3\xff\x42\x82\x84webm"));
        assert!(!is_webm(b"\x1a\x45\xdf\xa3\x87\x42\x82\xffwebm"));
        assert!(!is_webm(b"\x1a\x45\xdf\xa3\x87\x00\x82\x84webm"));
        let eight_byte_size = b"\x1a\x45\xdf\xa3\x01\0\0\0\0\0\0\x07\x42\x82\x84webm";
        assert!(is_webm(eight_byte_size));
        assert!(!is_webm(
            b"\x1a\x45\xdf\xa3\x01\0\0\0\0\0\0\x08\x42\x82\x84webm"
        ));
    }

    #[test]
    fn active_document_formats_are_not_images() {
        for body in [
            &b"<!doctype html><script>alert(1)</script>"[..],
            &b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"[..],
            &b"%PDF-1.7"[..],
            &b"<?xml version=\"1.0\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"/>"[..],
        ] {
            assert_eq!(
                media_content_type(body).unwrap_err().status(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE
            );
        }
    }

    #[tokio::test]
    async fn the_guarded_client_refuses_a_private_source() {
        let (base, hits) = source().await;
        let guarded = crate::http::Outbound::new(crate::http::HttpClientCfg::default()).unwrap();
        let (status, _, body) = get(
            &app(guarded),
            &format!("/convert?url={}", q(&format!("{base}/img.png"))),
        )
        .await;
        assert_eq!(
            (status, &body[..]),
            (
                StatusCode::FORBIDDEN,
                &b"url host is not publicly routable"[..]
            )
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    /// A name that does not resolve gets the answer of a private address.
    #[tokio::test]
    async fn an_unresolved_source_gets_the_same_answer_as_a_private_one() {
        let cfg = crate::http::HttpClientCfg::default().with_connect_timeout(Duration::ZERO);
        let guarded = crate::http::Outbound::new(cfg).unwrap();
        let source = "https://nobody.example.com/img.png";
        let error = guarded.get(source).send().await.unwrap_err();
        assert!(
            matches!(error, crate::http::SendError::Unresolved(_)),
            "{error}"
        );
        let (status, _, body) = get(&app(guarded), &format!("/convert?url={}", q(source))).await;
        assert_eq!(
            (status, &body[..]),
            (
                StatusCode::FORBIDDEN,
                &b"url host is not publicly routable"[..]
            )
        );
    }

    /// Off the mirror posture a node sends nothing for `/convert`: a remote
    /// URL is refused before any fetch, and its own content URLs are read
    /// from the blob store.
    #[tokio::test]
    async fn without_remote_sources_only_this_nodes_own_content_converts() {
        let (base, hits) = source().await;
        let dir = std::env::temp_dir().join(format!(
            "catalyst-convert-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(320, 160, image::Rgb([10, 200, 10]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let hash = "bafkreiconvertownblobaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        storage
            .store(hash, Bytes::from(png.into_inner()))
            .await
            .unwrap();
        let html_hash = cid(7);
        storage
            .store(&html_hash, Bytes::from_static(b"<script>alert(1)</script>"))
            .await
            .unwrap();
        let videos = [(cid(8), "mp4"), (cid(9), "webm")];
        for (hash, format) in &videos {
            storage.store(hash, video(format)).await.unwrap();
        }
        let own = "https://node.example.org";
        let app = app_reading(
            crate::http::Outbound::for_tests(),
            ConvertSources {
                remote: false,
                own_url: Some(url::Url::parse(own).unwrap()),
                storage: Some(storage),
                read_through: None,
            },
        );

        for remote in [
            format!("{base}/img.png"),
            format!("https://elsewhere.example.org/content/contents/{hash}"),
            format!("{own}/content/contents/{hash}?x=1"),
            format!("{own}/lambdas/x"),
        ] {
            let (status, _, body) = get(&app, &format!("/convert?url={}", q(&remote))).await;
            assert_eq!(
                (status, &body[..]),
                (
                    StatusCode::FORBIDDEN,
                    &b"this node converts only its own /content/contents/ files"[..]
                ),
                "{remote}"
            );
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0, "nothing was fetched");

        let mine = q(&format!("{own}/content/contents/{hash}"));
        let (status, headers, body) = get(&app, &format!("/media/convert?url={mine}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/png");
        assert!(body.starts_with(b"\x89PNG"));
        let (status, headers, body) = get(&app, &format!("/convert?width=80&url={mine}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/jpeg");
        let decoded = image::load_from_memory(&body).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (80, 40));
        let absent = q(&format!("{own}/content/contents/bafkreimissing"));
        let (status, _, _) = get(&app, &format!("/convert?url={absent}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let html = q(&format!("{own}/content/contents/{html_hash}"));
        for width in ["", "&width=80"] {
            let (status, _, body) = get(&app, &format!("/convert?url={html}{width}")).await;
            assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
            assert!(body.is_empty());
        }
        for (hash, format) in videos {
            let url = q(&format!("{own}/content/contents/{hash}"));
            let uri = format!("/convert?url={url}");
            let (status, headers, body) = get(&app, &uri).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(headers[header::CONTENT_TYPE], format!("video/{format}"));
            assert_eq!(body, video(format));
            assert_eq!(
                get(&app, &format!("{uri}&width=80")).await.0,
                StatusCode::UNSUPPORTED_MEDIA_TYPE
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_content_moderation_guards_warm_originals_and_derivatives() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-convert-moderation-{}",
            uuid::Uuid::new_v4()
        ));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        storage.denylist().bind_authority(pool.clone());
        let hash = cid(1);
        storage.store(&hash, png(320, 160)).await.unwrap();
        let app = app_reading(
            crate::http::Outbound::for_tests(),
            ConvertSources {
                remote: false,
                own_url: Some(url::Url::parse("https://node.example.org").unwrap()),
                storage: Some(storage),
                read_through: None,
            },
        );
        let uri = format!(
            "/convert?url={}",
            q(&format!("https://node.example.org/content/contents/{hash}"))
        );
        let thumb = format!("{uri}&width=80");
        for uri in [&uri, &thumb] {
            assert_eq!(get(&app, uri).await.0, StatusCode::OK);
        }
        sqlx::query("INSERT INTO content.denylist(id,added_by) VALUES ($1,'test')")
            .bind(&hash)
            .execute(&pool)
            .await
            .unwrap();
        for uri in [&uri, &thumb] {
            assert_eq!(get(&app, uri).await.0, StatusCode::NOT_FOUND);
        }
        sqlx::query("DELETE FROM content.denylist WHERE id=$1")
            .bind(&hash)
            .execute(&pool)
            .await
            .unwrap();
        for uri in [&uri, &thumb] {
            assert_eq!(get(&app, uri).await.0, StatusCode::OK);
        }
        pool.close().await;
        for uri in [&uri, &thumb] {
            assert_eq!(get(&app, uri).await.0, StatusCode::SERVICE_UNAVAILABLE);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The stored file of `n`, of `size` bytes that start with `head`, and an app that reads it.
    async fn stored(pool: &sqlx::PgPool, n: usize, head: &[u8], size: usize) -> (Router, Bytes) {
        let dir = std::env::temp_dir().join(format!("catalyst-convert-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        let mut file = head.to_vec();
        file.resize(size, 7);
        let file = Bytes::from(file);
        storage.store(&cid(n), file.clone()).await.unwrap();
        let settings = Settings::for_tests(BackendKind::Disabled);
        let backend = Backend::build(&settings, reqwest::Client::new());
        let app = router(Arc::new(
            MediaState::with_backend(pool.clone(), settings, backend).with_convert_sources(
                ConvertSources {
                    own_url: Some(url::Url::parse("https://node.example.org").unwrap()),
                    storage: Some(storage),
                    ..ConvertSources::default()
                },
            ),
        ));
        (app, file)
    }

    fn stored_uri(n: usize) -> String {
        format!(
            "/convert?url={}",
            q(&format!(
                "https://node.example.org/content/contents/{}",
                cid(n)
            ))
        )
    }

    #[tokio::test]
    async fn a_large_stored_original_is_sent_as_it_is_read() {
        use futures::StreamExt;

        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let size = CONVERT_CACHE_MAX_BODY + 1;
        let (app, file) = stored(&pool, 1, &video("mp4"), size).await;
        let request = |method: &str| {
            Request::builder()
                .method(method)
                .uri(stored_uri(1))
                .body(Body::empty())
                .unwrap()
        };
        let response = app.clone().oneshot(request("GET")).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH],
            size.to_string().as_str()
        );
        let pins = "SELECT count(*) FROM ops.blob_handoff_pins WHERE cid = $1";
        let pinned: i64 = sqlx::query_scalar(pins)
            .bind(cid(1))
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(pinned, 1, "the file stays stored while it is sent");
        let mut body = response.into_body().into_data_stream();
        let mut sent = Vec::new();
        while let Some(part) = body.next().await {
            let part = part.unwrap();
            assert!(part.len() <= 64 * 1024, "{} bytes in one part", part.len());
            sent.extend_from_slice(&part);
        }
        assert!(sent == file);

        let head = app.oneshot(request("HEAD")).await.unwrap();
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(
            head.headers()[header::CONTENT_LENGTH],
            size.to_string().as_str()
        );
    }

    #[tokio::test]
    async fn a_large_stored_file_of_another_type_is_refused() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let (app, _) = stored(&pool, 2, b"glTF", CONVERT_CACHE_MAX_BODY + 1).await;
        let (status, _, body) = get(&app, &stored_uri(2)).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn a_url_fragment_names_the_same_source() {
        let (base, hits) = source().await;
        let app = app(crate::http::Outbound::for_tests());
        for fragment in ["", "#1", "#2"] {
            let uri = format!("/convert?url={}", q(&format!("{base}/img.png{fragment}")));
            assert_eq!(get(&app, &uri).await.0, StatusCode::OK);
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// An app with `limits` that reads remote sources as `serve` does.
    fn app_limited(limits: OriginalLimits) -> Router {
        router(Arc::new(state_limited(limits)))
    }

    fn state_limited(limits: OriginalLimits) -> MediaState {
        let http = crate::http::Outbound::new(crate::http::HttpClientCfg::serve(4))
            .unwrap()
            .allowing_private_hosts();
        let settings = Settings::for_tests(BackendKind::Disabled);
        let backend = Backend::build(&settings, reqwest::Client::new());
        let mut state = MediaState::with_backend(lazy_pool(), settings, backend)
            .with_http(http)
            .with_convert_sources(ConvertSources {
                remote: true,
                ..ConvertSources::default()
            });
        state.originals = limits;
        state
    }

    /// The answer to `client`'s request for the original at `url`.
    fn ask(app: &Router, client: &str, url: &str) -> tokio::task::JoinHandle<Response> {
        let request = Request::get(format!("/convert?url={}", q(url)))
            .header("x-real-ip", client)
            .body(Body::empty())
            .unwrap();
        let answer = app.clone().oneshot(request);
        tokio::spawn(async move { answer.await.unwrap() })
    }

    /// Moves the clock on at once; the network keeps its own time.
    async fn pass(time: Duration) {
        tokio::time::pause();
        tokio::time::advance(time).await;
        tokio::time::resume();
    }

    async fn soon<T>(late: &str, future: impl Future<Output = T>) -> T {
        let done = timeout(Duration::from_secs(3), future).await;
        done.unwrap_or_else(|_| panic!("{late}"))
    }

    async fn free(slots: &Semaphore, permits: usize) {
        while slots.available_permits() != permits {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    #[tokio::test]
    async fn a_large_original_arrives_whole() {
        let (base, _) = source().await;
        let app = app_limited(OriginalLimits::default());
        let size = large_video().len().to_string();
        for (path, length) in [("large/0", Some(size.as_str())), ("unsized/0", None)] {
            let uri = format!("/convert?url={}", q(&format!("{base}/{path}")));
            for method in ["GET", "HEAD"] {
                let (status, headers, body) = request(&app, method, &uri).await;
                assert_eq!(status, StatusCode::OK, "{method} {path}");
                assert_eq!(headers[header::CONTENT_TYPE], "video/mp4");
                assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=86400");
                let stated = headers.get(header::CONTENT_LENGTH);
                assert_eq!(stated.map(|v| v.to_str().unwrap()), length);
                assert!(method == "HEAD" || body == large_video(), "{path}");
            }
        }
    }

    #[tokio::test]
    async fn an_original_of_up_to_64_mib_arrives_whole_over_a_connection() {
        let (base, _) = source().await;
        let app = app_limited(OriginalLimits::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        for (path, stated, whole) in [
            ("full", Some(MAX_BODY_BYTES as u64), true),
            ("full-unsized", None, true),
            ("endless", None, false),
        ] {
            let url = format!("{node}/convert?url={}", q(&format!("{base}/{path}")));
            let answer = reqwest::get(url).await.unwrap();
            assert_eq!(answer.status(), StatusCode::OK, "{path}");
            assert_eq!(answer.content_length(), stated, "{path}");
            let (mut read, mut ended_well) = (0, true);
            let mut body = answer.bytes_stream();
            while let Some(part) = body.next().await {
                match part {
                    Ok(part) => read += part.len(),
                    Err(_) => ended_well = false,
                }
            }
            assert_eq!(ended_well, whole, "{path}");
            let least = MAX_BODY_BYTES - if whole { 0 } else { 1024 * 1024 };
            assert!((least..=MAX_BODY_BYTES).contains(&read), "{path}: {read}");
        }
    }

    /// Two large ones nobody reads hold both slots.
    #[tokio::test]
    async fn a_small_original_does_not_wait_for_large_ones_being_sent() {
        let (base, _) = source().await;
        let app = app_limited(OriginalLimits {
            relays: Arc::new(Semaphore::new(2)),
            ..OriginalLimits::default()
        });
        let fetch = |path: &str| ask(&app, "", &format!("{base}{path}"));
        let unread = [
            fetch("/large/0").await.unwrap(),
            fetch("/unsized/1").await.unwrap(),
        ];
        let mut third = fetch("/large/2");
        let wait = Duration::from_millis(500);
        assert!(
            timeout(wait, &mut third).await.is_err(),
            "the third large one waits"
        );
        for (path, status) in [
            ("/img.png", StatusCode::OK),
            ("/unsized.png", StatusCode::OK),
            ("/unsized-missing", StatusCode::NOT_FOUND),
        ] {
            let served = soon("it waits for a large one", fetch(path)).await;
            assert_eq!(served.unwrap().status(), status, "{path}");
        }
        drop(unread);
        assert_eq!(third.await.unwrap().status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn a_large_original_of_an_unstated_size_does_not_wait_for_a_relay() {
        let (base, hits) = source().await;
        let app = app_limited(OriginalLimits {
            remote: Arc::new(Semaphore::new(3)),
            relays: Arc::new(Semaphore::new(0)),
            ..OriginalLimits::default()
        });
        let large = ask(&app, "203.0.113.1", &format!("{base}/unsized/0"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let small = ask(&app, "203.0.113.2", &format!("{base}/img.png"));
        let small = soon("the small one waits for its memory", small).await;
        assert_eq!(small.unwrap().status(), StatusCode::OK);
        let large = soon("the large one waits", large).await.unwrap();
        assert_eq!(large.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(large.headers()[header::RETRY_AFTER], "1");
        assert_eq!(hits.load(Ordering::SeqCst), 2, "each source is asked once");
    }

    #[tokio::test]
    async fn a_source_is_read_for_a_bounded_time_before_its_answer_starts() {
        let (base, hits) = source().await;
        let limits = OriginalLimits::default();
        let (remote, relays) = (limits.remote.clone(), limits.relays.clone());
        let app = app_limited(limits);
        let silent = ask(&app, "", &format!("{base}/silent"));
        while hits.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        pass(SOURCE_READ).await;
        let answer = soon("it waits for a status", silent).await.unwrap();
        assert_eq!(answer.status(), StatusCode::GATEWAY_TIMEOUT);
        for (path, held, status) in [
            ("stalled", 1, StatusCode::GATEWAY_TIMEOUT),
            ("stalled-unsized", 3, StatusCode::GATEWAY_TIMEOUT),
            ("paused-unsized", 3, StatusCode::OK),
        ] {
            let stalled = ask(&app, "", &format!("{base}/{path}"));
            soon("it is read", free(&remote, 64 - held)).await;
            // What the source sends at once arrives before the clock moves.
            tokio::time::sleep(Duration::from_millis(100)).await;
            pass(SOURCE_READ).await;
            soon("the slow source keeps its memory", free(&remote, 64)).await;
            let answer = stalled.await.unwrap();
            assert_eq!(answer.status(), status, "{path}");
            if status == StatusCode::OK {
                assert_eq!(
                    relays.available_permits(),
                    63,
                    "it is relayed as a large one"
                );
                let mut body = answer.into_body().into_data_stream();
                let mut read = 0;
                while read < 2 * TYPE_BYTES {
                    read += soon("it is not sent", body.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .len();
                }
            }
        }
    }

    #[tokio::test]
    async fn a_large_original_is_sent_for_a_bounded_time() {
        let (base, _) = source().await;
        let limits = OriginalLimits::default();
        let relays = limits.relays.clone();
        let app = app_limited(limits);
        let open = async |path: &str| {
            let answer = ask(&app, "", &format!("{base}/{path}")).await.unwrap();
            assert_eq!(relays.available_permits(), 63);
            answer.into_body().into_data_stream()
        };

        let mut unread = open("large/0").await;
        pass(RELAY_STEP).await;
        soon("an answer nobody reads keeps its slot", free(&relays, 64)).await;
        while let Some(Ok(_)) = unread.next().await {}
        // Each reads that many bytes every 50 seconds.
        for (rounds, bytes) in [
            (RELAY_TIME.as_secs() / 50, 50 * RELAY_RATE as usize),
            (2, TYPE_BYTES),
        ] {
            let mut slow = open("endless").await;
            for _ in 0..rounds {
                assert_eq!(relays.available_permits(), 63, "{bytes} bytes are in time");
                let mut read = 0;
                while read < bytes {
                    read += slow.next().await.unwrap().unwrap().len();
                }
                // The relay passes the next part on before the clock moves.
                tokio::time::sleep(Duration::from_millis(10)).await;
                pass(Duration::from_secs(50)).await;
            }
            soon("a slow client keeps its slot", free(&relays, 64)).await;
            let rest: Vec<_> = slow.collect().await;
            assert!(rest.last().unwrap().is_err(), "it is not read as whole");
        }
    }

    #[tokio::test]
    async fn one_client_does_not_take_every_slot() {
        let (base, _) = source().await;
        let limits = OriginalLimits {
            remote: Arc::new(Semaphore::new(32)),
            ..OriginalLimits::default()
        };
        let remote = limits.remote.clone();
        let app = app_limited(limits);
        let _stalled: Vec<_> = (0..32)
            .map(|n| ask(&app, "203.0.113.1", &format!("{base}/stalled?{n}")))
            .collect();
        soon("its slots are taken", free(&remote, 16)).await;
        let picture = format!("{base}/img.png");
        let own = ask(&app, "203.0.113.1", &picture);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let other = soon("another client waits", ask(&app, "203.0.113.2", &picture));
        assert_eq!(other.await.unwrap().status(), StatusCode::OK);
        assert!(!own.is_finished(), "the first one waits for its own slots");
    }

    #[test]
    fn an_original_is_counted_for_an_address_that_names_one_client() {
        for (address, client) in [
            ("203.0.113.7", Some("203.0.113.7")),
            ("2001:db8:1:2:3::4", Some("2001:db8:1:2::/64")),
            ("10.0.0.1", None),
            ("127.0.0.1", None),
            ("", None),
        ] {
            let headers = HeaderMap::from_iter([(
                header::HeaderName::from_static("x-real-ip"),
                HeaderValue::from_static(address),
            )]);
            assert_eq!(client_of(&headers).as_deref(), client, "{address}");
        }
        assert_eq!(client_of(&HeaderMap::new()), None);
    }

    #[tokio::test]
    async fn a_stored_original_does_not_wait_for_remote_ones() {
        let dir = std::env::temp_dir().join(format!("catalyst-convert-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        storage.store(&cid(1), png(4, 4)).await.unwrap();
        let settings = Settings::for_tests(BackendKind::Disabled);
        let backend = Backend::build(&settings, reqwest::Client::new());
        let mut state = MediaState::with_backend(lazy_pool(), settings, backend)
            .with_convert_sources(ConvertSources {
                own_url: Some(url::Url::parse("https://node.example.org").unwrap()),
                storage: Some(storage),
                ..ConvertSources::default()
            });
        state.originals.remote = Arc::new(Semaphore::new(0));
        let app = router(Arc::new(state));
        let uri = stored_uri(1);
        let served = soon("the stored file waits", get(&app, &uri)).await;
        assert_eq!(served.0, StatusCode::OK);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn every_request_waits_for_its_turn_once() {
        let (base, hits) = source().await;
        let app = app_limited(OriginalLimits {
            remote: Arc::new(Semaphore::new(0)),
            clients: ClientSlots::new(1),
            ..OriginalLimits::default()
        });
        // Five clients on one source, then one client on five.
        let one = format!("{base}/img.png");
        let mut asked: Vec<_> = (1..=5)
            .map(|n| ask(&app, &format!("203.0.113.{n}"), &one))
            .collect();
        asked.extend((1..=5).map(|n| ask(&app, "203.0.113.9", &format!("{one}?{n}"))));
        while hits.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        pass(THUMBNAIL_WAIT).await;
        for (n, asked) in asked.into_iter().enumerate() {
            let answer = soon(&format!("request {n} waits again"), asked).await;
            let (parts, body) = answer.unwrap().into_parts();
            assert_eq!(parts.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(parts.headers[header::RETRY_AFTER], "1");
            let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
            assert_eq!(body, ORIGINALS_BUSY);
        }
    }

    #[tokio::test]
    async fn a_request_outlasts_the_wait_of_the_one_that_fetches_for_it() {
        let (base, hits) = source().await;
        let limits = OriginalLimits {
            remote: Arc::new(Semaphore::new(0)),
            ..OriginalLimits::default()
        };
        let remote = limits.remote.clone();
        let app = app_limited(limits);
        let url = format!("{base}/img.png");
        let first = ask(&app, "203.0.113.1", &url);
        while hits.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        pass(THUMBNAIL_WAIT / 2).await;
        let second = ask(&app, "203.0.113.2", &url);
        tokio::time::sleep(Duration::from_millis(100)).await;
        pass(THUMBNAIL_WAIT / 2).await;
        let first = soon("the first one waits on", first).await.unwrap();
        assert_eq!(first.status(), StatusCode::SERVICE_UNAVAILABLE);
        remote.add_permits(64);
        let second = soon("the second one is not served", second).await.unwrap();
        assert_eq!(second.status(), StatusCode::OK);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    /// Two requests for one thumbnail, the second 10 seconds after the first; the one slot is
    /// taken until the first gives up, or longer.
    #[tokio::test]
    async fn a_thumbnail_request_waits_its_own_time_after_the_one_that_fetches_for_it() {
        for freed in [true, false] {
            let (base, hits) = source().await;
            let state = state_limited(OriginalLimits::default()).with_convert_slots(1, 8);
            let state = Arc::new(state);
            let held = state.convert_slots.acquire(Duration::ZERO).await;
            let mut held = Some(held.unwrap());
            let app = router(state.clone());
            let uri = format!("/convert?width=80&url={}", q(&format!("{base}/img.png")));
            let ask = || {
                let (app, uri) = (app.clone(), uri.clone());
                tokio::spawn(async move { get(&app, &uri).await })
            };
            let asked = async |n: usize| {
                while hits.load(Ordering::SeqCst) < n {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            };

            let first = ask();
            soon("the source is not asked", asked(1)).await;
            pass(THUMBNAIL_WAIT / 2).await;
            let second = ask();
            tokio::time::sleep(Duration::from_millis(100)).await;
            pass(THUMBNAIL_WAIT / 2).await;
            let (status, headers, body) = soon("the first one waits on", first).await.unwrap();
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(headers[header::RETRY_AFTER], "1");
            assert_eq!(body, THUMBNAILS_BUSY);
            soon("the second one does not ask", asked(2)).await;
            assert!(!second.is_finished(), "it has 10 seconds left");
            let expected = if freed {
                drop(held.take());
                StatusCode::OK
            } else {
                pass(THUMBNAIL_WAIT / 2).await;
                StatusCode::SERVICE_UNAVAILABLE
            };
            let second = soon("the second one waits on", second).await.unwrap();
            assert_eq!(second.0, expected);
            assert_eq!(hits.load(Ordering::SeqCst), 2, "each one asks once");
        }
    }

    #[tokio::test]
    async fn the_time_of_its_source_is_not_part_of_the_wait_of_a_thumbnail() {
        let (hits, answers) = (Arc::new(Semaphore::new(0)), Arc::new(Semaphore::new(0)));
        let (hit, gate, png) = (hits.clone(), answers.clone(), png(400, 200));
        let slow = async move || {
            hit.add_permits(1);
            gate.acquire().await.unwrap().forget();
            png
        };
        let stub = Router::new().route("/slow.png", axum::routing::get(slow));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/slow.png", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });

        let state = state_limited(OriginalLimits::default()).with_convert_slots(1, 8);
        let state = Arc::new(state);
        let held = state.convert_slots.acquire(Duration::ZERO).await.unwrap();
        let app = router(state.clone());
        let uri = format!("/convert?width=80&url={}", q(&url));
        let asked = tokio::spawn(async move { get(&app, &uri).await });
        soon("the source is not asked", hits.acquire())
            .await
            .unwrap()
            .forget();
        pass(SOURCE_READ * 3 / 4).await;
        answers.add_permits(1);
        tokio::time::sleep(Duration::from_millis(100)).await;
        pass(THUMBNAIL_WAIT * 3 / 4).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!asked.is_finished(), "5 seconds of its wait are left");
        drop(held);
        let (status, ..) = soon("it is not served", asked).await.unwrap();
        assert_eq!(status, StatusCode::OK);
    }

    /// The source answers 503 twice, the second time after the first request's time is up.
    #[tokio::test]
    async fn requests_waiting_on_one_busy_source_share_its_refusal() {
        let hits = Arc::new(AtomicUsize::new(0));
        let answers = Arc::new(Semaphore::new(0));
        let (counter, gate) = (hits.clone(), answers.clone());
        let busy = move || {
            let retry_after = ["0", "3600"][counter.fetch_add(1, Ordering::SeqCst).min(1)];
            let gate = gate.clone();
            async move {
                gate.acquire().await.unwrap().forget();
                let headers = [(header::RETRY_AFTER, retry_after)];
                (StatusCode::SERVICE_UNAVAILABLE, headers)
            }
        };
        let stub = Router::new().route("/busy.png", axum::routing::get(busy));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/busy.png", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
        let asked = async |n: usize| {
            while hits.load(Ordering::SeqCst) < n {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };

        let app = app_limited(OriginalLimits::default());
        let first = ask(&app, "203.0.113.1", &url);
        soon("the source is not asked", asked(1)).await;
        pass(THUMBNAIL_WAIT / 2).await;
        let second = ask(&app, "203.0.113.2", &url);
        tokio::time::sleep(Duration::from_millis(100)).await;
        answers.add_permits(1);
        soon("the source is not asked again", asked(2)).await;
        pass(THUMBNAIL_WAIT / 2).await;
        answers.add_permits(2);
        for answer in [first, second] {
            let answer = soon("it waits on", answer).await.unwrap();
            assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2, "the second one asks again");
    }

    #[tokio::test]
    async fn requests_waiting_on_one_large_source_are_each_sent_it() {
        let (base, _) = source().await;
        let app = app_limited(OriginalLimits::default());
        for path in ["large/7", "unsized/7"] {
            let url = format!("{base}/{path}");
            let asked: Vec<_> = (0..4).map(|_| ask(&app, "203.0.113.1", &url)).collect();
            for answer in asked {
                let body = answer.await.unwrap().into_body();
                let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                assert!(body == large_video());
            }
        }
    }

    /// A content URL: `bafkrei` and 52 base32 characters, the `n`th.
    fn cid(n: usize) -> String {
        let tag: String = n
            .to_string()
            .bytes()
            .map(|d| (d - b'0' + b'b') as char)
            .collect();
        format!("bafkrei{tag:a>52}")
    }

    #[tokio::test]
    async fn a_page_burst_of_thumbnails_waits_in_line_and_is_served() {
        let (base, hits) = source().await;
        let app = app_with(
            crate::http::Outbound::for_tests(),
            ConvertSources {
                remote: true,
                ..ConvertSources::default()
            },
            2,
            64,
        );
        let mut burst = tokio::task::JoinSet::new();
        for n in 0..40 {
            let app = app.clone();
            let url = q(&format!("{base}/content/contents/{}", cid(n)));
            burst.spawn(async move {
                get(&app, &format!("/media/convert?width=80&url={url}"))
                    .await
                    .0
            });
        }
        let statuses = burst.join_all().await;
        assert!(
            statuses.iter().all(|s| *s == StatusCode::OK),
            "{statuses:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 40);
    }

    #[tokio::test]
    async fn a_memoized_answer_never_waits_for_a_slot() {
        let (base, _) = source().await;
        let settings = Settings::for_tests(BackendKind::Disabled);
        let backend = Backend::build(&settings, reqwest::Client::new());
        let state = Arc::new(
            MediaState::with_backend(lazy_pool(), settings, backend)
                .with_convert_sources(ConvertSources {
                    remote: true,
                    ..ConvertSources::default()
                })
                .with_convert_slots(1, 1),
        );
        let app = router(state.clone());
        let warm = format!(
            "/media/convert?width=80&url={}",
            q(&format!("{base}/img.png"))
        );
        assert_eq!(get(&app, &warm).await.0, StatusCode::OK);

        let slot = state.convert_slots.acquire(Duration::ZERO).await.unwrap();
        let line = state.convert_slots.admitted.try_acquire().unwrap();
        assert_eq!(
            get(&app, &warm).await.0,
            StatusCode::OK,
            "served from the memo"
        );
        let cold = format!(
            "/media/convert?width=80&url={}",
            q(&format!("{base}/content/contents/{}", cid(9)))
        );
        let (status, headers, _) = get(&app, &cold).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "the line is full");
        assert_eq!(headers[header::RETRY_AFTER], "1");
        drop((slot, line));
        assert_eq!(get(&app, &cold).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_rate_limited_source_is_asked_again_unless_it_bans() {
        let flaky = Arc::new(AtomicUsize::new(0));
        let banned = Arc::new(AtomicUsize::new(0));
        let png = png(400, 200);
        let stub = Router::new()
            .route(
                "/flaky.png",
                axum::routing::get({
                    let hits = flaky.clone();
                    move || {
                        let png = png.clone();
                        let hit = hits.fetch_add(1, Ordering::SeqCst);
                        async move {
                            if hit < 2 {
                                (
                                    StatusCode::TOO_MANY_REQUESTS,
                                    [(header::RETRY_AFTER, "1")],
                                    Bytes::new(),
                                )
                            } else {
                                (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], png)
                            }
                        }
                    }
                }),
            )
            .route(
                "/banned.png",
                axum::routing::get({
                    let hits = banned.clone();
                    move || {
                        hits.fetch_add(1, Ordering::SeqCst);
                        async {
                            (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(header::RETRY_AFTER, "3600")],
                                "slow down",
                            )
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
        let app = app(crate::http::Outbound::for_tests());

        let url = q(&format!("{base}/flaky.png"));
        let (status, headers, _) = get(&app, &format!("/convert?width=80&url={url}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/jpeg");
        assert_eq!(flaky.load(Ordering::SeqCst), 3, "two 429s, then the file");

        let url = q(&format!("{base}/banned.png"));
        let (status, _, body) = get(&app, &format!("/convert?width=80&url={url}")).await;
        assert_eq!(
            (status, &body[..]),
            (
                StatusCode::TOO_MANY_REQUESTS,
                &b"upstream media request failed"[..]
            )
        );
        assert_eq!(
            banned.load(Ordering::SeqCst),
            1,
            "an hour's Retry-After is not waited out"
        );
    }

    /// A content file is the same bytes on every host: the copy this node
    /// holds is converted and the host the URL names is never asked.
    #[tokio::test]
    async fn a_content_url_on_any_host_is_read_from_the_store_first() {
        let (base, hits) = source().await;
        let dir = std::env::temp_dir().join(format!(
            "catalyst-convert-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Arc::new(crate::storage::Storage::from_config(&dir).await.unwrap());
        let held = cid(1);
        storage.store(&held, png(320, 160)).await.unwrap();
        let app = app_reading(
            crate::http::Outbound::for_tests(),
            ConvertSources {
                remote: true,
                storage: Some(storage),
                ..ConvertSources::default()
            },
        );

        let url = q(&format!("{base}/content/contents/{held}"));
        let (status, headers, body) = get(&app, &format!("/convert?width=80&url={url}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/jpeg");
        let decoded = image::load_from_memory(&body).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (80, 40));
        assert_eq!(hits.load(Ordering::SeqCst), 0, "served from the store");

        let url = q(&format!("{base}/content/contents/{}", cid(2)));
        let (status, _, body) = get(&app, &format!("/convert?width=80&url={url}")).await;
        assert_eq!(status, StatusCode::OK);
        let decoded = image::load_from_memory(&body).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (80, 40));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "a file the store lacks is fetched"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_canonical_content_path_names_a_content_hash() {
        let hash = |s: &str| ConvertSources::content_hash(&url::Url::parse(s).unwrap());
        let cid = cid(3);
        assert_eq!(
            hash(&format!(
                "https://peer-ec1.decentraland.org/content/contents/{cid}"
            )),
            Some(cid.clone())
        );
        for other in [
            format!("https://peer.example.org/content/contents/{cid}?x=1"),
            format!("https://peer.example.org/contents/{cid}"),
            "https://peer.example.org/content/contents/not-a-cid".to_string(),
            format!("https://peer.example.org/content/contents/{cid}/x"),
        ] {
            assert_eq!(hash(&other), None, "{other}");
        }
    }

    #[test]
    fn only_a_small_success_is_cacheable() {
        let of = |size: usize| answer(StatusCode::OK, "image/png", vec![0; size].into());
        assert!(matches!(of(CONVERT_CACHE_MAX_BODY), Answer::Kept(_)));
        assert!(matches!(of(CONVERT_CACHE_MAX_BODY + 1), Answer::Sent(_)));
    }

    mod poster_tests;
}
