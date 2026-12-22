use alloy_core::primitives::Address;
use alloy_signer_local::PrivateKeySigner;
use anyhow::anyhow;
use bevy::prelude::*;
use common::{rpc::RPCSendableMessage, structs::ChainLink, util::AsH160};
use http::StatusCode;
use std::{ops::RangeInclusive, str::FromStr, time::Duration};

use serde::{Deserialize, Serialize};

use crate::SimpleAuthChain;
#[allow(unused_imports)]
use platform::ReqwestBuilderExt;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateRequest {
    pub method: String,
    pub params: Vec<serde_json::Value>, // Using serde_json::Value for unknown[]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_chain: Option<SimpleAuthChain>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializedRequest {
    request_id: String,
    code: Option<i32>,
    expiration: Option<String>,
    /// Reads the outcome again until it is acknowledged; a server without receipts sends none.
    /// Only for the bodies sent back to that server: never logged, never in a url.
    resume_token: Option<String>,
}

fn auth_front_url() -> String {
    common::base_domain::url(common::base_domain::Service::AuthPage, "/requests")
}
const AUTH_SERVER_TIMEOUT: Duration = Duration::from_secs(600);

struct RequestTiming {
    /// Between polls. Doubles with each failed poll in a row, up to `longest_wait`.
    poll_interval: Duration,
    longest_wait: Duration,
    call_timeout: Duration,
    acknowledge_timeout: Duration,
    /// The least and the most a request is waited for, whatever the local clock makes of its
    /// expiry.
    lifetime: RangeInclusive<Duration>,
}

const REQUEST_TIMING: RequestTiming = RequestTiming {
    poll_interval: Duration::from_secs(1),
    longest_wait: Duration::from_secs(5),
    call_timeout: Duration::from_secs(15),
    acknowledge_timeout: Duration::from_secs(2),
    // the servers keep a request for five minutes
    lifetime: Duration::from_secs(300)..=Duration::from_secs(600),
};

fn http_client() -> reqwest::Client {
    platform::http_client_builder()
        .use_native_tls()
        .build()
        .unwrap()
}

/// What the wallet answered: its result, or the message of its refusal.
type Outcome = Result<serde_json::Value, String>;

enum Poll {
    Pending,
    Answered(Outcome),
    /// The server gave the outcome out already, or the request expired.
    Gone,
}

fn parse_outcome(text: &str) -> Result<Outcome, anyhow::Error> {
    let mut outcome: serde_json::Map<String, serde_json::Value> = serde_json::from_str(text)?;
    match (outcome.remove("result"), outcome.remove("error")) {
        (Some(result), _) if !result.is_null() => Ok(Ok(result)),
        (_, Some(error)) if !error.is_null() => Ok(Err(error["message"]
            .as_str()
            .map_or_else(|| error.to_string(), str::to_owned))),
        (Some(null), _) => Ok(Ok(null)),
        (None, _) => anyhow::bail!("an outcome with no result or error"),
    }
}

async fn poll_outcome(
    auth_api: &str,
    request: &InitializedRequest,
    timing: &RequestTiming,
) -> Result<Poll, anyhow::Error> {
    let id = &request.request_id;
    let call = match &request.resume_token {
        Some(token) => http_client()
            .post(format!("{auth_api}/v2/requests/{id}/resume"))
            .json(&serde_json::json!({ "resumeToken": token })),
        None => http_client().get(format!("{auth_api}/requests/{id}")),
    };
    let response = call
        .timeout(timing.call_timeout)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    match response.status() {
        // expired, or a replica that doesn't know the request or the route
        StatusCode::NOT_FOUND => return Ok(Poll::Pending),
        StatusCode::GONE if request.resume_token.is_none() => return Ok(Poll::Gone),
        _ => (),
    }
    let text = async { response.error_for_status()?.text().await }
        .await
        .map_err(reqwest::Error::without_url)?;
    if text.is_empty() {
        return Ok(Poll::Pending);
    }
    parse_outcome(&text).map(Poll::Answered)
}

/// Lets the server forget a delivered outcome. Best effort: it does at the expiry anyway.
async fn acknowledge_outcome(auth_api: &str, request: &InitializedRequest, timing: &RequestTiming) {
    let Some(token) = &request.resume_token else {
        return;
    };
    let id = &request.request_id;
    let sent = http_client()
        .post(format!("{auth_api}/v2/requests/{id}/acknowledge"))
        .json(&serde_json::json!({ "resumeToken": token }))
        .timeout(timing.acknowledge_timeout)
        .send()
        .await;
    if let Err(e) = sent {
        debug!("outcome not acknowledged: {}", e.without_url());
    }
}

fn outcome_unknown(reason: &str) -> anyhow::Error {
    anyhow!(
        "the outcome of this request is unknown: {reason}. It may have been approved: check the \
         account's activity before trying again"
    )
}

/// Waits for the outcome of a request whose page is open. The request can be approved until it
/// expires, so a failed poll says nothing about it and only the wallet's refusal is a failure.
async fn await_outcome(
    auth_api: &str,
    request: &InitializedRequest,
    timing: &RequestTiming,
) -> Result<serde_json::Value, anyhow::Error> {
    let start = web_time::Instant::now();
    let lifetime = request
        .expiration
        .as_deref()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .and_then(|at| (at.to_utc() - chrono::Utc::now()).to_std().ok())
        .unwrap_or_default()
        .clamp(*timing.lifetime.start(), *timing.lifetime.end());
    let mut failures = 0u32;
    loop {
        match poll_outcome(auth_api, request, timing).await {
            Ok(Poll::Answered(outcome)) => {
                acknowledge_outcome(auth_api, request, timing).await;
                return outcome.map_err(|e| anyhow!("remote server returned error: {e}"));
            }
            Ok(Poll::Gone) => return Err(outcome_unknown("the server no longer holds it")),
            Ok(Poll::Pending) => failures = 0,
            Err(e) => {
                failures += 1;
                warn!("polling a signing request failed ({failures} in a row): {e}");
            }
        }
        let left = lifetime.saturating_sub(start.elapsed());
        if left.is_zero() {
            return Err(outcome_unknown("no answer came before it expired"));
        }
        let wait = timing.poll_interval * 2u32.pow(failures.saturating_sub(1).min(8));
        async_std::task::sleep(wait.min(timing.longest_wait).min(left)).await;
    }
}

async fn init_request(
    auth_api: &str,
    request: CreateRequest,
    timing: &RequestTiming,
) -> Result<InitializedRequest, anyhow::Error> {
    let response = http_client()
        .post(format!("{auth_api}/requests?outcomeAck=1"))
        .json(&request)
        .timeout(timing.call_timeout)
        .send()
        .await?;

    if response.status().is_success() {
        let response = response.json::<InitializedRequest>().await?;
        Ok(response)
    } else {
        let status_code = response.status().as_u16();
        let response = response.text().await?;
        anyhow::bail!("Error creating request {status_code}: ${response}")
    }
}

/// Creates the request once and opens its page once. The server picks the id and only its answer
/// says it, so a request whose answer was lost has no page and can never be approved.
async fn approve_in_browser(
    auth_api: &str,
    request: CreateRequest,
    timing: &RequestTiming,
    abandoned: impl FnOnce() -> bool,
    open_page: impl FnOnce(&str) -> Result<(), anyhow::Error>,
) -> Result<serde_json::Value, anyhow::Error> {
    let request = init_request(auth_api, request, timing)
        .await
        .map_err(|e| anyhow!("nothing was opened for approval: {e}"))?;

    println!(
        "send_async code (tbd integrate into flow properly when there's a test case): {:?}",
        request.code
    );

    if abandoned() {
        anyhow::bail!("nothing was opened for approval: the scene is gone");
    }
    open_page(&request.request_id)?;
    await_outcome(auth_api, &request, timing).await
}

/// Asks the player's wallet, on a page in the browser. `abandoned` is whether the caller stopped
/// waiting, asked before the page opens.
pub async fn remote_send_async(
    message: RPCSendableMessage,
    auth_chain: Option<SimpleAuthChain>,
    abandoned: impl FnOnce() -> bool,
) -> Result<serde_json::Value, anyhow::Error> {
    approve_in_browser(
        &common::base_domain::service(common::base_domain::Service::AuthApi),
        CreateRequest {
            method: message.method,
            params: message.params,
            auth_chain,
        },
        &REQUEST_TIMING,
        abandoned,
        |request_id| {
            let url = format!(
                "{}/{request_id}?targetConfigId=alternative",
                auth_front_url()
            );
            Ok(opener::open_browser(url)?)
        },
    )
    .await
}

/// The auth-server sign-in relay (`dcl_personal_sign` via `/requests`) was retired in 2026-07.
/// Sign-in now runs entirely in the browser: the auth site builds the AuthIdentity itself,
/// stores it with `POST /identities`, and hands the id back through a `decentraland://` deep
/// link, which reaches us via the launcher's bridge file (see `platform::deeplink`). We then
/// collect the identity with `GET /identities/{id}`; it is single-use, expires after an hour,
/// and must be fetched from the same IP that created it.
pub struct RemoteEphemeralRequest {
    /// Client-minted UUID v4 (the site rejects anything else); it is embedded in the auth URL
    /// and echoed back on the deep link as `authRequestId`, so we only consume our own link.
    request_id: String,
}

pub async fn init_remote_ephemeral_request() -> Result<RemoteEphemeralRequest, anyhow::Error> {
    platform::deeplink::ensure_scheme_handler()?;
    Ok(RemoteEphemeralRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
    })
}

pub async fn finish_remote_ephemeral_request(
    request: RemoteEphemeralRequest,
) -> Result<(Address, PrivateKeySigner, Vec<ChainLink>, u64), anyhow::Error> {
    let RemoteEphemeralRequest { request_id } = request;

    // `bridgeOnly`: an installed launcher must relay the link to us rather than start unity
    let url = format!(
        "{}/{request_id}?targetConfigId=alternative&flow=deeplink&bridgeOnly",
        auth_front_url()
    );
    info!("opening {url} for sign-in");
    opener::open_browser(url)?;

    let identity_id = platform::deeplink::await_signin(&request_id, AUTH_SERVER_TIMEOUT).await?;
    info!("sign-in link received for request {request_id}, fetching identity");
    let identity = fetch_identity(&identity_id).await?;
    let (signer, ephemeral_wallet, delegates) = auth_identity_parts(identity)?;
    Ok((signer, ephemeral_wallet, delegates, 1))
}

#[derive(Deserialize)]
struct IdentityResponse {
    identity: AuthIdentity,
}

/// The standard Decentraland AuthIdentity, as served by `GET /identities/{id}` and as the web
/// page stores it in localStorage.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthIdentity {
    ephemeral_identity: EphemeralIdentity,
    auth_chain: Vec<ChainLink>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EphemeralIdentity {
    #[serde(default)]
    address: Option<String>,
    // absent when the page keeps the key and signs for us (see `EphemeralKey::Remote`)
    #[serde(default)]
    private_key: Option<String>,
}

async fn fetch_identity(identity_id: &str) -> Result<AuthIdentity, anyhow::Error> {
    let url = common::base_domain::url(
        common::base_domain::Service::AuthApi,
        &format!("/identities/{identity_id}"),
    );
    let response = platform::http_client_builder()
        .use_native_tls()
        .build()
        .unwrap()
        .get(url)
        .timeout(AUTH_SERVER_TIMEOUT)
        .send()
        .await?;

    match response.status() {
        status if status.is_success() => Ok(response.json::<IdentityResponse>().await?.identity),
        StatusCode::NOT_FOUND => anyhow::bail!("sign-in was not found or was already used"),
        StatusCode::GONE => anyhow::bail!("sign-in expired before it was collected"),
        StatusCode::FORBIDDEN => anyhow::bail!(
            "sign-in was created from a different IP address (a VPN or private relay may be interfering)"
        ),
        status => {
            let body = response.text().await.unwrap_or_default();
            anyhow::bail!("error fetching sign-in identity {status}: {body}")
        }
    }
}

/// Split an AuthIdentity into the pieces the wallet needs: the root (signer) address, the
/// ephemeral PrivateKeySigner, and the delegate chain (everything except the SIGNER link).
pub fn auth_identity_parts(
    identity: AuthIdentity,
) -> Result<(Address, PrivateKeySigner, Vec<ChainLink>), anyhow::Error> {
    match auth_identity_key_parts(identity)? {
        (root_address, EphemeralKey::Local(ephemeral_wallet), delegates) => {
            Ok((root_address, ephemeral_wallet, delegates))
        }
        (_, EphemeralKey::Remote(_), _) => anyhow::bail!("identity has no ephemeral private key"),
    }
}

/// The ephemeral key of an AuthIdentity: the key itself, or (when the page that holds it keeps
/// it, and signs for us through `remote_signer`) its address.
pub enum EphemeralKey {
    Local(PrivateKeySigner),
    Remote(Address),
}

/// `auth_identity_parts`, for an identity that may come without its private key.
pub fn auth_identity_key_parts(
    identity: AuthIdentity,
) -> Result<(Address, EphemeralKey, Vec<ChainLink>), anyhow::Error> {
    let signer = identity
        .auth_chain
        .iter()
        .find(|link| link.ty == "SIGNER")
        .ok_or_else(|| anyhow!("identity missing SIGNER link"))?;
    let root_address = signer
        .payload
        .as_h160()
        .ok_or_else(|| anyhow!("bad root address: {:?}", signer.payload))?;

    let ephemeral_key = match (
        identity.ephemeral_identity.private_key.as_deref(),
        identity.ephemeral_identity.address.as_deref(),
    ) {
        (Some(key), _) => EphemeralKey::Local(
            PrivateKeySigner::from_str(key.trim().trim_start_matches("0x"))
                .map_err(|e| anyhow!("bad ephemeral key: {e}"))?,
        ),
        (None, Some(address)) => EphemeralKey::Remote(
            Address::from_str(address.trim()).map_err(|e| anyhow!("bad ephemeral address: {e}"))?,
        ),
        (None, None) => anyhow::bail!("identity missing ephemeral key"),
    };

    let delegates: Vec<ChainLink> = identity
        .auth_chain
        .into_iter()
        .filter(|link| link.ty != "SIGNER")
        .collect();
    if delegates.is_empty() {
        anyhow::bail!("identity missing ephemeral delegate link");
    }

    Ok((root_address, ephemeral_key, delegates))
}

/// Decode the base64(JSON) form the web page forwards from localStorage.
pub fn parse_auth_identity(payload: &str) -> Result<AuthIdentity, anyhow::Error> {
    use base64::Engine as _;
    let json = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| anyhow!("bad identity base64: {e}"))?;
    serde_json::from_slice(&json).map_err(|e| anyhow!("bad identity json: {e}"))
}

#[cfg(test)]
mod tests;
