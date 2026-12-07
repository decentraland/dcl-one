//! `~system/SceneStorage`: a scene's authoritative server reads and writes the scene's world
//! storage for it.
//!
//! The scene names an operation (get, set, delete or list a value, or read an environment
//! variable), never a route or a host. Only a server holding a valid storage delegation for the
//! scene answers: it builds the storage route (`/values...`, `/players...`, `/env...`), sends it to
//! the storage service it is configured with (`Service::Storage`), signed with that delegation,
//! with its own client (no redirects, a timeout), and answers with the result. Anywhere else the
//! answer is `Unavailable`.
//!
//! Compatibility for scenes built before `~system/SceneStorage`, removable once they are rebuilt:
//! on a server, a scene's `signedFetch` to `https://storage.decentraland.org` or
//! `https://storage.decentraland.zone` is sent the same way, its scheme and host dropped, and its
//! response is the `signedFetch` result.

use bevy::{
    platform::collections::HashMap,
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use common::{
    rpc::{
        RpcCall, RpcCallEvent, RpcOrigin, RpcResultSender, SceneStorageAnswer, SceneStorageError,
        SceneStorageFailure, SceneStorageOp, SceneStorageReply, SceneStorageValue,
        SignedFetchReply, SignedFetchRequest,
    },
    sets::SceneSets,
    structs::server_mode,
    util::{DespawnWith, TaskCompat, TaskExt},
};
use wallet::delegation::{StorageDelegation, StorageDelegations, STORAGE_HOSTS};

/// A scene's storage requests in flight at once; more are refused as `RateLimited`. A backstop:
/// the scene runtime sends each in one of the scene's five request slots.
pub(crate) const MAX_IN_FLIGHT_PER_SCENE: usize = 16;
/// The most a request's body may be, as much as a scene server accepts in a response.
pub(crate) const MAX_REQUEST_BYTES: usize = 10 * 1024 * 1024;
const MAX_PATH_BYTES: usize = 2048;
const MAX_QUERY_BYTES: usize = 8192;
const MAX_CONTENT_TYPE_BYTES: usize = 256;

/// The storage route families a scene may reach.
const ROUTES: [&str; 3] = ["values", "players", "env"];

/// The storage service's key limit, in characters.
const MAX_KEY_CHARS: usize = 255;
/// The storage service's default per-value limits (`WORLD_STORAGE_MAX_VALUE_SIZE_BYTES`,
/// `PLAYER_STORAGE_MAX_VALUE_SIZE_BYTES`).
pub(crate) const MAX_SCENE_VALUE_BYTES: usize = 512 * 1024;
pub(crate) const MAX_PLAYER_VALUE_BYTES: usize = 100 * 1024;
/// The storage service's list bounds.
pub(crate) const MAX_LIST_LIMIT: u32 = 100;
pub(crate) const MAX_LIST_OFFSET: u32 = 100_000;

/// What the scene sent, checked before anything is signed or sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StorageCall {
    /// uppercase
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    pub body: Option<Vec<u8>>,
    pub content_type: Option<String>,
}

/// A URL path or query byte that needs no escaping: unreserved, sub-delims, `:` and `@` (and, in a
/// query, `/` and `?`). `%` is checked apart.
fn plain_url_byte(b: u8, query: bool) -> bool {
    b.is_ascii_alphanumeric()
        || b"-._~!$&'()*+,;=:@".contains(&b)
        || (query && matches!(b, b'/' | b'?'))
}

/// Only plain bytes and well-formed percent escapes.
fn well_escaped(text: &str, query: bool) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if !(i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit())
            {
                return false;
            }
            i += 3;
        } else if plain_url_byte(bytes[i], query) {
            i += 1;
        } else {
            return false;
        }
    }
    true
}

/// A storage route path: `/` and segments, the first one a storage route family, none empty, `.`
/// or `..` (escaped or not), each made of URL path bytes.
fn valid_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    if path.len() > MAX_PATH_BYTES {
        return false;
    }
    let mut segments = rest.split('/');
    if !segments.next().is_some_and(|first| ROUTES.contains(&first)) {
        return false;
    }
    rest.split('/').all(|segment| {
        let dots = segment.to_ascii_lowercase().replace("%2e", ".");
        !segment.is_empty() && dots != "." && dots != ".." && well_escaped(segment, false)
    })
}

/// Checks a storage request. Its path and query go out exactly as given.
pub(crate) fn validate(
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<Vec<u8>>,
    content_type: Option<String>,
) -> Result<StorageCall, SceneStorageError> {
    let method = ["GET", "PUT", "POST", "DELETE"]
        .into_iter()
        .find(|allowed| allowed.eq_ignore_ascii_case(method))
        .ok_or(SceneStorageError::InvalidRequest)?;
    let query = query.filter(|query| !query.is_empty());
    let query_ok = query.is_none_or(|q| q.len() <= MAX_QUERY_BYTES && well_escaped(q, true));
    let body_ok = body.as_ref().is_none_or(|b| b.len() <= MAX_REQUEST_BYTES);
    let content_type_ok = content_type.as_deref().is_none_or(|c| {
        (1..=MAX_CONTENT_TYPE_BYTES).contains(&c.len())
            && c.bytes().all(|b| (0x20..0x7f).contains(&b))
    });
    if !(valid_path(path) && query_ok && body_ok && content_type_ok) {
        return Err(SceneStorageError::InvalidRequest);
    }
    Ok(StorageCall {
        method: method.to_owned(),
        path: path.to_owned(),
        query: query.map(str::to_owned),
        body,
        content_type,
    })
}

/// `text` percent-encoded as JavaScript's `encodeURIComponent` does.
pub(crate) fn encode_component(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// A query value: as `encodeURIComponent`, and `'` escaped, as a URL's query escapes it.
fn encode_query_value(text: &str) -> String {
    encode_component(text).replace('\'', "%27")
}

/// A storage key: not empty, `.` or `..`, no NUL, at most [`MAX_KEY_CHARS`] characters.
fn valid_key(key: &str) -> bool {
    !matches!(key, "" | "." | "..") && !key.contains('\0') && key.chars().count() <= MAX_KEY_CHARS
}

/// A player's storage: `0x` and 40 hex digits, lowercased as the storage service stores it.
fn player_address(player: &str) -> Option<String> {
    let hex = player.strip_prefix("0x")?;
    (hex.len() == 40 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| player.to_ascii_lowercase())
}

/// What a typed operation's answer is read as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Expect {
    Value,
    Write,
    /// with the offset asked for
    List(u32),
    Env,
}

/// The storage route a typed operation goes to, or why it is refused. Keys, prefix and player
/// are percent-encoded as the SDK's `encodeURIComponent` does.
pub(crate) fn route(op: &SceneStorageOp) -> Result<(StorageCall, Expect), &'static str> {
    let scope = |player: &Option<String>| -> Result<String, &'static str> {
        match player {
            None => Ok(String::new()),
            Some(player) => player_address(player)
                .map(|address| format!("/players/{address}"))
                .ok_or("the player is not a 0x address"),
        }
    };
    let value_path = |key: &str, player: &Option<String>| -> Result<String, &'static str> {
        if !valid_key(key) {
            return Err("the key is empty, \".\", \"..\", has a NUL or is too long");
        }
        Ok(format!(
            "{}/values/{}",
            scope(player)?,
            encode_component(key)
        ))
    };
    let call = |method: &str, path: String| StorageCall {
        method: method.to_owned(),
        path,
        query: None,
        body: None,
        content_type: None,
    };
    Ok(match op {
        SceneStorageOp::GetValue { key, player } => {
            (call("GET", value_path(key, player)?), Expect::Value)
        }
        SceneStorageOp::DeleteValue { key, player } => {
            (call("DELETE", value_path(key, player)?), Expect::Write)
        }
        SceneStorageOp::SetValue {
            key,
            value_json,
            player,
        } => {
            let max = match player {
                None => MAX_SCENE_VALUE_BYTES,
                Some(_) => MAX_PLAYER_VALUE_BYTES,
            };
            if value_json.len() > max {
                return Err("the value is too large");
            }
            if serde_json::from_str::<serde::de::IgnoredAny>(value_json).is_err() {
                return Err("the value is not one JSON value");
            }
            let mut call = call("PUT", value_path(key, player)?);
            call.body = Some(format!("{{\"value\":{value_json}}}").into_bytes());
            call.content_type = Some("application/json".to_owned());
            (call, Expect::Write)
        }
        SceneStorageOp::ListValues {
            prefix,
            limit,
            offset,
            player,
        } => {
            if limit.is_some_and(|limit| limit > MAX_LIST_LIMIT) {
                return Err("the limit is above 100");
            }
            if offset.is_some_and(|offset| offset > MAX_LIST_OFFSET) {
                return Err("the offset is above 100000");
            }
            if prefix.as_deref().is_some_and(|prefix| {
                prefix.contains('\0') || prefix.chars().count() > MAX_KEY_CHARS
            }) {
                return Err("the prefix has a NUL or is too long");
            }
            // as the SDK: an empty prefix and a zero limit or offset are left out
            let mut query = Vec::new();
            if let Some(prefix) = prefix.as_deref().filter(|prefix| !prefix.is_empty()) {
                query.push(format!("prefix={}", encode_query_value(prefix)));
            }
            if let Some(limit) = limit.filter(|limit| *limit > 0) {
                query.push(format!("limit={limit}"));
            }
            if let Some(offset) = offset.filter(|offset| *offset > 0) {
                query.push(format!("offset={offset}"));
            }
            let mut call = call("GET", format!("{}/values", scope(player)?));
            call.query = (!query.is_empty()).then(|| query.join("&"));
            (call, Expect::List(offset.unwrap_or(0)))
        }
        SceneStorageOp::GetEnv { key } => {
            if !valid_key(key) {
                return Err("the key is empty, \".\", \"..\", has a NUL or is too long");
            }
            (
                call("GET", format!("/env/{}", encode_component(key))),
                Expect::Env,
            )
        }
    })
}

/// A typed operation's result from the storage service's answer: 404 is "not found" for a value or
/// an environment variable, 429 is `RateLimited`, any other status outside 2xx (a delete's 404
/// included) is `Service`, and a 2xx body is read as the route answers it.
pub(crate) fn typed_reply(expect: Expect, answer: SceneStorageAnswer) -> SceneStorageReply {
    let received = answer.body.as_ref().map_or(0, Vec::len) as u64;
    let status = answer.status.filter(|_| answer.error.is_none());
    let result = match (answer.error, status) {
        (error, None) | (error @ Some(_), _) => {
            let error = error.unwrap_or(SceneStorageError::Network as i32);
            Err(SceneStorageFailure {
                error,
                status: None,
                message: Some(refusal_message(error).to_owned()),
            })
        }
        (None, Some(429)) => Err(SceneStorageFailure::new(
            SceneStorageError::RateLimited,
            Some(429),
            "the storage service refused for rate",
        )),
        (None, Some(404)) if expect == Expect::Value => Ok(SceneStorageValue::Value(None)),
        (None, Some(404)) if expect == Expect::Env => Ok(SceneStorageValue::Env(None)),
        (None, Some(status @ 200..=299)) => {
            read_body(expect, answer.body.as_deref().unwrap_or_default()).ok_or_else(|| {
                SceneStorageFailure::new(
                    SceneStorageError::Service,
                    Some(status),
                    "the storage service answered an unexpected body",
                )
            })
        }
        (None, Some(status)) => Err(SceneStorageFailure::new(
            SceneStorageError::Service,
            Some(status),
            format!("the storage service answered {status}"),
        )),
    };
    SceneStorageReply {
        status,
        received,
        result,
    }
}

fn refusal_message(error: i32) -> &'static str {
    match error {
        e if e == SceneStorageError::Unavailable as i32 => "scene storage is not available here",
        e if e == SceneStorageError::InvalidRequest as i32 => {
            "invalid key, player, prefix, limit, offset or value"
        }
        e if e == SceneStorageError::RateLimited as i32 => "too many storage requests in flight",
        _ => "the storage service could not be reached",
    }
}

/// A 2xx body: `{"value": X}` for a value (X as JSON text), `{"value": "..."}` for an environment
/// variable, `{"data": [{"key", "value"}], "pagination": {"offset", "total"}}` for a list. None if
/// it is not.
fn read_body(expect: Expect, body: &[u8]) -> Option<SceneStorageValue> {
    use serde::Deserialize;
    use serde_json::value::RawValue;

    #[derive(Deserialize)]
    struct Stored<'a> {
        #[serde(borrow)]
        value: &'a RawValue,
    }
    #[derive(Deserialize)]
    struct Env {
        value: String,
    }
    #[derive(Deserialize)]
    struct Entry<'a> {
        key: String,
        #[serde(borrow)]
        value: &'a RawValue,
    }
    #[derive(Deserialize, Default)]
    struct Pagination {
        offset: Option<u32>,
        total: Option<u32>,
    }
    #[derive(Deserialize)]
    struct Listed<'a> {
        #[serde(borrow)]
        data: Vec<Entry<'a>>,
        #[serde(default)]
        pagination: Option<Pagination>,
    }

    Some(match expect {
        Expect::Write => SceneStorageValue::Written,
        Expect::Value => {
            let stored: Stored = serde_json::from_slice(body).ok()?;
            SceneStorageValue::Value(Some(stored.value.get().to_owned()))
        }
        Expect::Env => {
            let env: Env = serde_json::from_slice(body).ok()?;
            SceneStorageValue::Env(Some(env.value))
        }
        Expect::List(asked) => {
            let listed: Listed = serde_json::from_slice(body).ok()?;
            let pagination = listed.pagination.unwrap_or_default();
            // as the SDK: the offset asked for and the page's size when the body leaves them out
            let total = pagination
                .total
                .unwrap_or(u32::try_from(listed.data.len()).ok()?);
            SceneStorageValue::Values {
                values: listed
                    .data
                    .into_iter()
                    .map(|entry| (entry.key, entry.value.get().to_owned()))
                    .collect(),
                offset: pagination.offset.unwrap_or(asked),
                total,
            }
        }
    })
}

/// The path and query of a URL at exactly `https://storage.decentraland.org` or
/// `https://storage.decentraland.zone` (any case, default port, no credentials), as the URL
/// carries them (still percent-encoded). Anything else, a preview realm's storage included, is
/// None.
pub(crate) fn hardcoded_storage_route(uri: &str) -> Option<(String, Option<String>)> {
    let url = url::Url::parse(uri).ok()?;
    let exact = url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url
            .host_str()
            .is_some_and(|host| STORAGE_HOSTS.contains(&host));
    exact.then(|| (url.path().to_owned(), url.query().map(str::to_owned)))
}

/// A scene's signed fetch the engine sends itself: one to a hardcoded storage host. Its body
/// crosses only from a server's scenes, and a signed body that did not cross is refused.
pub(crate) fn diverted_signed_fetch(
    request: &SignedFetchRequest,
) -> Option<Result<StorageCall, SceneStorageError>> {
    let (path, query) = hardcoded_storage_route(&request.uri)?;
    if request.body_hash.is_some() != request.body.is_some() {
        return Some(Err(SceneStorageError::InvalidRequest));
    }
    Some(validate(
        &request.method,
        &path,
        query.as_deref(),
        request.body.clone().map(String::into_bytes),
        request.content_type.clone(),
    ))
}

/// The storage service a server sends its scenes' storage requests to: an https URL with a host
/// and no credentials, query or fragment; its path, if any, prefixes every request's. Why not,
/// otherwise.
pub fn storage_base(storage: &str) -> Result<url::Url, &'static str> {
    let url = url::Url::parse(storage).map_err(|_| "the storage service is not a url")?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err("the storage service must be an https url");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("the storage service must not carry credentials");
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("the storage service must not have a query or fragment");
    }
    Ok(url)
}

/// The URL a storage request goes to: the base's path, then the request's path and query, exactly
/// as given. None if parsing would change them, so what is signed is what is sent.
pub(crate) fn target_url(base: &url::Url, call: &StorageCall) -> Option<url::Url> {
    let prefix = base.path().trim_end_matches('/');
    let mut raw = format!("{}{}", base.as_str().trim_end_matches('/'), call.path);
    if let Some(query) = &call.query {
        raw.push('?');
        raw.push_str(query);
    }
    let url = url::Url::parse(&raw).ok()?;
    (url.path() == format!("{prefix}{}", call.path) && url.query() == call.query.as_deref())
        .then_some(url)
}

/// The delegation a storage request is signed with: only a server's, for this scene, unexpired.
pub(crate) fn delegation_for<'a>(
    delegations: Option<&'a StorageDelegations>,
    server: bool,
    scene: &str,
    now_millis: i64,
) -> Option<&'a StorageDelegation> {
    delegations
        .filter(|_| server)?
        .get(scene)
        .filter(|delegation| !delegation.is_expired(now_millis))
}

/// Everything a storage request needs before it is sent, or the refusal the scene gets.
pub(crate) fn admit(
    call: Result<StorageCall, SceneStorageError>,
    delegation: Option<&StorageDelegation>,
    in_flight: usize,
    storage: &str,
) -> Result<(url::Url, StorageCall, StorageDelegation), SceneStorageError> {
    let delegation = delegation.ok_or(SceneStorageError::Unavailable)?;
    let call = call?;
    if in_flight >= MAX_IN_FLIGHT_PER_SCENE {
        return Err(SceneStorageError::RateLimited);
    }
    let base = storage_base(storage).map_err(|why| {
        warn!("scene storage: {why}; not sending");
        SceneStorageError::Unavailable
    })?;
    let url = target_url(&base, &call).ok_or(SceneStorageError::InvalidRequest)?;
    Ok((url, call, delegation.clone()))
}

/// Who waits for a storage answer.
#[derive(Debug, Clone)]
pub(crate) enum Reply {
    /// how its answer is read, and why its operation was refused, if it was
    SceneStorage(
        Expect,
        Option<&'static str>,
        RpcResultSender<SceneStorageReply>,
    ),
    SignedFetch(RpcResultSender<Result<SignedFetchReply, String>>),
}

impl Reply {
    fn is_cancelled(&self) -> bool {
        match self {
            Reply::SceneStorage(_, _, sender) => sender.is_cancelled(),
            Reply::SignedFetch(sender) => sender.is_cancelled(),
        }
    }

    pub(crate) fn send(&self, answer: SceneStorageAnswer) {
        match self {
            Reply::SceneStorage(expect, why, sender) => {
                let mut reply = typed_reply(*expect, answer);
                if let (Err(failure), Some(why)) = (&mut reply.result, why) {
                    if failure.error == SceneStorageError::InvalidRequest as i32 {
                        failure.message = Some((*why).to_owned());
                    }
                }
                sender.send(reply)
            }
            Reply::SignedFetch(sender) => {
                sender.send(Ok(SignedFetchReply::Performed(as_fetch_answer(answer))))
            }
        }
    }
}

/// A refusal as a signed fetch sees it: a request that is not a storage route is answered as
/// the storage service answers one, 404, and too many in flight as 429. The rest stay errors.
pub(crate) fn as_fetch_answer(answer: SceneStorageAnswer) -> SceneStorageAnswer {
    let status = match answer.error {
        Some(e) if e == SceneStorageError::InvalidRequest as i32 => 404,
        Some(e) if e == SceneStorageError::RateLimited as i32 => 429,
        _ => return answer,
    };
    SceneStorageAnswer::answered(status, Vec::new(), None)
}

/// Signing and sending a storage request, and reading the answer.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod remote {
    use bevy::log::{error, warn};
    use common::rpc::{SceneStorageAnswer, SceneStorageError};
    use wallet::delegation::StorageDelegation;

    use super::StorageCall;

    /// As much as a scene server lets a scene's own fetch receive.
    pub(crate) const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
    /// As long as a scene server lets a scene's own fetch take.
    const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

    /// The client for the storage service: no redirects, since a redirect would carry the signed
    /// headers wherever it points, and [`REQUEST_TIMEOUT`]. None if it cannot be built.
    pub(crate) fn http_client() -> Option<&'static reqwest::Client> {
        static CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
        CLIENT
            .get_or_init(|| {
                platform::http_client_builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(REQUEST_TIMEOUT)
                    .build()
                    .map_err(|error| error!("scene storage: cannot build the HTTP client: {error}"))
                    .ok()
            })
            .as_ref()
    }

    /// The response body, or None past [`MAX_RESPONSE_BYTES`].
    async fn capped_body(mut response: reqwest::Response) -> Option<Vec<u8>> {
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        Some(body)
    }

    /// Sign `call` for `url`'s path with the delegation, send it, and answer the response.
    pub(crate) async fn send(
        url: url::Url,
        call: StorageCall,
        delegation: StorageDelegation,
    ) -> SceneStorageAnswer {
        use sha2::{Digest, Sha256};

        let network = || SceneStorageAnswer::refused(SceneStorageError::Network);
        let Some(client) = http_client() else {
            return network();
        };
        let Ok(method) = reqwest::Method::from_bytes(call.method.as_bytes()) else {
            return SceneStorageAnswer::refused(SceneStorageError::InvalidRequest);
        };
        let Ok(uri) = url.as_str().parse::<http::Uri>() else {
            return SceneStorageAnswer::refused(SceneStorageError::InvalidRequest);
        };
        let body_hash = call
            .body
            .as_ref()
            .map(|body| format!("{:x}", Sha256::digest(body)));
        let headers = match wallet::delegation::sign_delegated(
            &call.method,
            &uri,
            &delegation.wallet,
            &delegation.meta,
            body_hash,
            &delegation.scope_header,
        )
        .await
        {
            Ok(headers) => headers,
            Err(error) => {
                error!("scene storage: signing failed: {error}");
                return SceneStorageAnswer::refused(SceneStorageError::Unavailable);
            }
        };
        let mut request = client.request(method, url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if let Some(content_type) = call.content_type {
            request = request.header(reqwest::header::CONTENT_TYPE, content_type);
        }
        if let Some(body) = call.body {
            request = request.body(body);
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                warn!("scene storage: the storage service did not answer: {error}");
                return network();
            }
        };
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        match capped_body(response).await {
            Some(body) => SceneStorageAnswer::answered(status, body, content_type),
            None => network(),
        }
    }
}

/// `~system/SceneStorage`, and a server's signed fetches to the hardcoded storage hosts.
pub struct SceneStoragePlugin;

impl Plugin for SceneStoragePlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            (handle_scene_storage, answer_scene_storage)
                .chain()
                .in_set(SceneSets::RestrictedActions),
        );
    }
}

/// One storage request on its way, despawned with the scene that asked (`DespawnWith`).
#[derive(Component)]
pub(crate) struct PendingSceneStorage {
    scene: Entity,
    reply: Reply,
    task: Task<SceneStorageAnswer>,
}

/// A scene's storage request in `call`, if any, and who waits for its answer. A signed fetch is
/// one only on a server (`server`: server mode, holding storage delegations) and only to a
/// hardcoded storage host; any other is signed by `handle_sign_request`.
pub(crate) fn storage_request(
    call: &RpcCall,
    server: bool,
) -> Option<(Reply, Result<StorageCall, SceneStorageError>)> {
    match call {
        RpcCall::SceneStorage(request) => Some(match route(&request.op) {
            Ok((call, expect)) => (
                Reply::SceneStorage(expect, None, request.response.clone()),
                Ok(call),
            ),
            Err(why) => (
                Reply::SceneStorage(Expect::Write, Some(why), request.response.clone()),
                Err(SceneStorageError::InvalidRequest),
            ),
        }),
        RpcCall::SignedFetch(request) if server => Some((
            Reply::SignedFetch(request.response.clone()),
            diverted_signed_fetch(request)?,
        )),
        _ => None,
    }
}

pub(crate) fn handle_scene_storage(
    mut commands: Commands,
    mut events: EventReader<RpcCallEvent>,
    delegations: Option<Res<StorageDelegations>>,
    pending: Query<&PendingSceneStorage>,
) {
    // requests this pass starts, which `pending` cannot see yet: spawning is deferred
    let mut started: HashMap<Entity, usize> = HashMap::default();
    let now_millis = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(i64::MAX);
    let storage = common::base_domain::service(common::base_domain::Service::Storage);

    for ev in events.read() {
        let Some((reply, call)) = storage_request(&ev.call, delegations.is_some() && server_mode())
        else {
            continue;
        };
        if reply.is_cancelled() {
            continue;
        }
        let RpcOrigin::Scene { entity, hash } = &ev.origin else {
            reply.send(SceneStorageAnswer::refused(SceneStorageError::Unavailable));
            continue;
        };
        let delegation = delegation_for(delegations.as_deref(), server_mode(), hash, now_millis);
        let in_flight = pending.iter().filter(|p| p.scene == *entity).count()
            + started.get(entity).copied().unwrap_or(0);
        let (url, call, delegation) = match admit(call, delegation, in_flight, &storage) {
            Ok(admitted) => admitted,
            Err(error) => {
                reply.send(SceneStorageAnswer::refused(error));
                continue;
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        let task = IoTaskPool::get().spawn_compat(remote::send(url, call, delegation));
        // the web build holds no storage delegation, so nothing gets here
        #[cfg(target_arch = "wasm32")]
        let task = {
            let _ = (url, call, delegation);
            IoTaskPool::get()
                .spawn_compat(async { SceneStorageAnswer::refused(SceneStorageError::Unavailable) })
        };
        commands.spawn((
            PendingSceneStorage {
                scene: *entity,
                reply,
                task,
            },
            DespawnWith(*entity),
        ));
        *started.entry(*entity).or_default() += 1;
    }
}

/// Answers each request the storage service has settled, and despawns it.
pub(crate) fn answer_scene_storage(
    mut commands: Commands,
    mut pending: Query<(Entity, &mut PendingSceneStorage)>,
) {
    for (entity, mut request) in &mut pending {
        if let Some(answer) = request.task.complete() {
            request.reply.send(answer);
            commands.entity(entity).try_despawn();
        }
    }
}

#[cfg(test)]
mod tests;
