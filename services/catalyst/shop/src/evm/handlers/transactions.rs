use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Extension;
use axum::Json;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::evm::errors::ApiError;
use crate::evm::replay::{Admission, Previous, SignedCall};
use crate::evm::transaction::{
    MetaTxSender, ReservationDisposition, TransactionData, TransactionRow, VerifiedSignature,
    confirm_reservation_with, is_paid_call, meta_tx_inner_call, parse_send_transaction_request,
    reservation_disposition,
};
use crate::evm::upstream::UpstreamForwarder;
use crate::evm::{SharedState, metrics};
use crate::shared::auth_relays::recovery::{self, ClaimRef, Evidence};
use crate::shared::auth_relays::{
    self, Claim, Lookup, Refusal, RelayClaim, RelayState, RelayedCall, Settled,
};

/// `POST /transactions`. An error answered before anything was sent, or after a send attempt
/// that proves nothing went out, carries `"not_sent": true`: the only evidence a client takes
/// that it may release the buyer's credit and sign again. Every other failure, and every answer
/// forwarded from an upstream relay, is answered without it.
pub async fn send_transaction(
    State(state): State<SharedState>,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let started = std::time::Instant::now();
    // A request whose address names no one client is not burst-limited: a
    // shared bucket would throttle every caller behind the same gateway.
    let client = super::super::request_limit::client_source(
        &headers,
        peer.map(|Extension(ConnectInfo(peer))| peer),
        &state.settings.trusted_proxy_cidrs,
    );
    if let Some(key) = client
        && let Err(wait) = state.request_limit.check(&key)
    {
        let retry = wait
            .as_secs()
            .saturating_add(u64::from(wait.subsec_nanos() != 0))
            .max(1);
        // Throttling precedes parsing and cannot rule out an earlier relay,
        // even when the request carries no approval ID.
        let mut response = ApiError::RateLimited.into_response();
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, retry.into());
        super::super::metrics::request("rate_limited", started.elapsed());
        return response;
    }
    let (result, response) = match relay(&state, &headers, body).await {
        Ok(response) => (
            if response.status().is_success() {
                "ok"
            } else {
                "forwarded_error"
            },
            response,
        ),
        Err(Failure::NotSent(err)) => {
            super::super::metrics::validation(err.metric_reason());
            ("not_sent", err.into_not_sent_response())
        }
        Err(Failure::MaybeSent(err)) => ("uncertain", err.into_response()),
    };
    super::super::metrics::request(result, started.elapsed());
    response
}

enum Failure {
    /// Nothing was sent: no send was attempted, or the attempt proves nothing went out.
    NotSent(ApiError),
    /// The transaction may be out.
    MaybeSent(ApiError),
}

async fn relay(
    state: &SharedState,
    headers: &HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Result<Response, Failure> {
    use Failure::NotSent;
    let body = body.map_err(|e| NotSent(ApiError::MalformedBody(e.body_text())))?;
    let tx = parse_send_transaction_request(&body).map_err(NotSent)?;
    let named = named_request(headers).map_err(NotSent)?;
    // A later post of a request already relayed is answered from its claim before anything reads
    // the chain's current state: once the first call is mined its nonce is spent, so the same
    // signed call, or another signature over that nonce, would read as a refused signature.
    // A claim this node cannot read leaves the request's fate unknown: never `not_sent`.
    if let Some(request_id) = named.as_deref()
        && let Recovered::Answer(answer) = recovered(state, request_id, &tx, ClaimRead::Current)
            .await
            .map_err(Failure::MaybeSent)?
    {
        return answer;
    }

    let sender = match state.transaction.check_envelope(&tx) {
        Ok(sender) => sender,
        Err(err) if named.is_some() => {
            return reconciled(state, named.as_deref(), &tx, None, err).await;
        }
        Err(err) => return Err(NotSent(err)),
    };
    // Checkout or an intermediary can retry a signed execution.
    // Recover it before mutable checks, including the chain nonce and quota.
    let replay = if named.is_none() {
        match SignedCall::begin(
            &state.pool,
            state.settings.collections_chain_id,
            &tx,
            state.transaction.has_chain(),
        )
        .await
        .map_err(|e| Failure::MaybeSent(e.into()))?
        {
            Admission::Replay(previous) => return previous_answer(previous),
            Admission::Validate(call) => Some(call),
        }
    } else {
        None
    };
    let verified = match state
        .transaction
        .check_data(&state.settings, &state.contracts, &tx, &sender)
        .await
    {
        Ok(verified) => verified,
        Err(err) => return reconciled(state, named.as_deref(), &tx, replay, err).await,
    };

    if let Err(err) = crate::guards::relay::guard_meta_transaction(
        &state.pool,
        state.settings.collections_chain_id,
        sender.as_str(),
        &tx.params[0],
        &tx.params[1],
    )
    .await
    {
        return reconciled(state, named.as_deref(), &tx, replay, err).await;
    }

    let authorized = match state.transaction.authorize_relay().await {
        Ok(authorized) => authorized,
        Err(err) => return reconciled(state, named.as_deref(), &tx, replay, err).await,
    };
    if let Err(err) = state.transaction.check_transaction(&tx, &authorized).await {
        super::super::metrics::validation(match err {
            ApiError::RelayerUnavailable(_) => "simulation_unavailable",
            _ => "simulation",
        });
        return reconciled(state, named.as_deref(), &tx, replay, err).await;
    }

    let settles = match super::super::transaction::settled_assets(&state.settings, &tx) {
        Ok(assets) => assets,
        Err(err) => return reconciled(state, named.as_deref(), &tx, replay, err).await,
    };

    let session_id = uuid::Uuid::new_v4().to_string();

    // The approval request the call answers, when the post names one: claimed before any quota
    // or send, so that of its posts, from any device, at most one is ever sent.
    let claim = match named {
        None => None,
        Some(request_id) => {
            match claim_request(state, request_id, &tx, &sender, verified, &session_id).await? {
                Claimed::Taken(claim) => Some(claim),
                Claimed::Answer(response) => return Ok(response),
            }
        }
    };
    let claim = claim.as_ref();

    // Sales and credits spends are never held back by the free-call budget.
    let free_budget = (!is_paid_call(&state.settings, &tx))
        .then_some(state.settings.max_relayed_transactions_per_day);
    if let Err(err) = state
        .transaction
        .reserve(
            state.settings.max_transactions_per_day,
            free_budget,
            &sender,
            &session_id,
            state.settings.collections_chain_id,
            &tx.params[0],
            crate::evm::now(),
            replay.as_ref(),
            &settles,
        )
        .await
    {
        if claim.is_none() {
            return reconciled(state, None, &tx, replay, err).await;
        }
        settle_claim(state, claim, Settled::Released).await;
        return Err(NotSent(err));
    }

    if let Some(upstream) = authorized.upstream() {
        return forward_upstream(state, upstream, headers, &body, &sender, &session_id, claim)
            .await;
    }

    use super::super::recovery::Checkpoint;
    let checkpoint = match claim {
        None => Checkpoint::Reservation(&state.pool, &session_id),
        Some(claim) => Checkpoint::Approval(ClaimRef {
            pool: &state.pool,
            request_id: &claim.request_id,
            token: &claim.token,
        }),
    };
    let tx_hash = match authorized.send(&tx, Some(checkpoint)).await {
        Ok(hash) => hash,
        Err(err) => return Err(failed_send(state, &session_id, &sender, claim, err).await),
    };

    let committed = record_relay_hash(state, &session_id, claim, &tx_hash).await;
    // Forwarded and replayed calls returned earlier. The local relay
    // never waits for notification delivery or index publication.
    if committed
        && verified.is_some()
        && free_budget.is_none()
        && auth_relays::tx_hash(&tx_hash).is_some()
    {
        crate::jobs::hint(&state.pool, crate::market::chain_jobs::PURCHASE);
    }
    Ok(Json(json!({ "ok": true, "txHash": tx_hash })).into_response())
}

/// The claim this relay holds on an approval request for its call.
struct RequestClaim {
    request_id: String,
    /// The relay session's id: only it settles the claim.
    token: String,
    /// Until when the request's record, with the claim, is kept (UTC, [`auth_relays::kept_until`]):
    /// a settlement is retried until then, and no longer.
    kept_until: chrono::NaiveDateTime,
}

/// What a named post is answered when no record of its request is left (it never existed, or it
/// was deleted past its retention or revoked, with any claim it had): `relay_unknown`, without
/// `not_sent`. A deleted record proves nothing about what was relayed for it. This post sent
/// nothing.
fn missing_request(request_id: &str) -> ApiError {
    ApiError::RelayUnknown(format!(
        "No record of the approval request {request_id} is left, so whether a call was relayed \
         for it is unknown. This call was not sent."
    ))
}

enum Claimed {
    /// The request is this call's to relay.
    Taken(RequestClaim),
    /// Another post's call for the request was sent: its hash, and nothing is sent again.
    Answer(Response),
}

/// The approval request a post names ([`auth_relays::HEADER`]), as its canonical id; `None`
/// when it names none.
fn named_request(headers: &HeaderMap) -> Result<Option<String>, ApiError> {
    let Some(named) = headers.get(auth_relays::HEADER) else {
        return Ok(None);
    };
    named
        .to_str()
        .ok()
        .and_then(|v| uuid::Uuid::parse_str(v.trim()).ok())
        .map(|id| Some(id.hyphenated().to_string()))
        .ok_or_else(|| {
            ApiError::InvalidTransaction(format!(
                "Invalid {}: an approval request's id is a UUID.",
                auth_relays::HEADER
            ))
        })
}

/// What a post is answered for a request another post holds: the first call's hash once it is
/// sent (`200`, `deduplicated`, `same_call` saying whether it was this very signed call), or
/// `relay_in_flight` / `relay_unknown` (`409`, without `not_sent`: the request's call may land).
/// Nothing is sent for it.
fn held_answer(request_id: &str, held: RelayClaim, call_hash: &str) -> Result<Response, Failure> {
    match (held.state, held.tx_hash) {
        (RelayState::Sent, Some(hash)) => Ok(Json(json!({
            "ok": true,
            "txHash": hash,
            "deduplicated": true,
            "same_call": held.call_hash == call_hash,
        }))
        .into_response()),
        (RelayState::InFlight, _) => Err(Failure::MaybeSent(ApiError::RelayInFlight(format!(
            "The approval request {request_id} is being sent by another post. This call was not \
             sent."
        )))),
        _ => Err(Failure::MaybeSent(ApiError::RelayUnknown(format!(
            "The approval request {request_id} was relayed by another post whose outcome is \
             unknown. This call was not sent."
        )))),
    }
}

fn previous_answer(previous: Previous) -> Result<Response, Failure> {
    match previous {
        Previous::Sent(hash) => Ok(Json(json!({
            "ok": true, "txHash": hash, "deduplicated": true, "same_call": true,
        }))
        .into_response()),
        Previous::Unknown => Err(Failure::MaybeSent(ApiError::RelayUnknown(
            "An earlier post of this signed call has no confirmed result.".into(),
        ))),
    }
}

/// A post refused by a check before any claim (`err`, proving nothing of this post went out):
/// for a named request, answered from the request's claim if another post holds it for this same
/// call ([`recovered`]), read once the request row's lock is held ([`ClaimRead::Settled`]), so a
/// post that lost to another device's claim is never told `not_sent`; a claim it cannot read,
/// or a request with no record left, leaves the answer uncertain (no `not_sent`). Otherwise
/// `err`, not sent.
async fn reconciled(
    state: &SharedState,
    named: Option<&str>,
    tx: &TransactionData,
    replay: Option<SignedCall>,
    err: ApiError,
) -> Result<Response, Failure> {
    if let Some(call) = replay {
        return match call.refused(&state.pool).await {
            Ok(Some(previous)) => previous_answer(previous),
            Ok(None) => Err(Failure::NotSent(err)),
            Err(unread) => Err(Failure::MaybeSent(unread.into())),
        };
    }
    let Some(request_id) = named else {
        return Err(Failure::MaybeSent(err));
    };
    match recovered(state, request_id, tx, ClaimRead::Settled).await {
        Ok(Recovered::Answer(answer)) => answer,
        Ok(Recovered::NotHeld) => Err(Failure::NotSent(err)),
        Ok(Recovered::Missing) => {
            tracing::warn!(
                %request_id,
                refused = %err,
                "auth relay: a refused post's request has no record left; answering without not_sent"
            );
            Err(Failure::MaybeSent(missing_request(request_id)))
        }
        Err(unread) => {
            tracing::warn!(
                %request_id,
                error = %unread,
                refused = %err,
                "auth relay: a refused post's request could not be read; answering without not_sent"
            );
            Err(Failure::MaybeSent(unread))
        }
    }
}

/// How [`recovered`] reads a request's claim.
#[derive(Debug, Clone, Copy)]
enum ClaimRead {
    /// As it stands: a post's first look, before its checks.
    Current,
    /// Once the request row's lock is held, so a claim another post is taking has committed
    /// ([`auth_relays::recover_settled`]): before a post its checks refused is told `not_sent`.
    Settled,
}

/// What [`recovered`] found for a post of a named request.
enum Recovered {
    /// The request's claim answers the post.
    Answer(Result<Response, Failure>),
    /// No claim answers it: the request is not claimed, or the post is not its claim's call.
    NotHeld,
    /// No record of the request is left ([`ClaimRead::Settled`] only): nothing shows what was
    /// relayed for it.
    Missing,
}

/// A post of a request that is already claimed, answered from the claim without reading the
/// chain: when it is signed by the request's sender for the call the request reviewed, its
/// signature authenticated against what the claim's own call was verified against (the same
/// nonce and domain). [`Recovered::NotHeld`] when the request is not claimed, or the post is not
/// authenticated so: it then goes through every check, as a new call would.
async fn recovered(
    state: &SharedState,
    request_id: &str,
    tx: &TransactionData,
    read: ClaimRead,
) -> Result<Recovered, ApiError> {
    let recovery = match read {
        ClaimRead::Current => auth_relays::recover(&state.pool, request_id).await?,
        ClaimRead::Settled => match auth_relays::recover_settled(&state.pool, request_id).await? {
            Lookup::Claimed(recovery) => Some(recovery),
            Lookup::Unclaimed => None,
            Lookup::Missing => return Ok(Recovered::Missing),
        },
    };
    let Some(recovery) = recovery else {
        return Ok(Recovered::NotHeld);
    };
    let (contract, calldata) = (&tx.params[0], &tx.params[1]);
    let Some(inner) = meta_tx_inner_call(calldata) else {
        return Ok(Recovered::NotHeld);
    };
    let Some(sender) = recovery.sender.as_deref() else {
        return Ok(Recovered::NotHeld);
    };
    // The post's own `from` must be the account its calldata is signed for, as every relay
    // checks ([`MetaTxSender::from_meta_tx_calldata`]).
    if MetaTxSender::from_meta_tx_calldata(&tx.from, calldata)
        .map_or(true, |signed| !signed.as_str().eq_ignore_ascii_case(sender))
    {
        return Ok(Recovered::NotHeld);
    }
    let authentic = auth_relays::reviewed_call(contract, &inner) == recovery.claim.reviewed_call
        && VerifiedSignature::decode(&recovery.verified_as)
            .is_some_and(|verified| verified.authenticates(calldata, sender));
    if !authentic {
        return Ok(Recovered::NotHeld);
    }
    let call_hash = auth_relays::call_hash(sender, contract, calldata);
    Ok(Recovered::Answer(held_answer(
        request_id,
        recovery.claim,
        &call_hash,
    )))
}

/// Claims the approval request `request_id` for the post's call.
///
/// Only a call this node verified the signature of itself can claim a request: a node that
/// leaves the check to an upstream relay refuses, before any write, as a refused check is
/// ([`reconciled`]): a claim another node holds for this call answers it, a request with no record
/// left is unknown, and only a request still there with no claim for it is `not_sent`. Another
/// post holding the request answers for this one ([`held_answer`]). A request that cannot be
/// claimed for this call (expired, another sender, another call, answered without a relay) is
/// refused with `not_sent`, and nothing is reserved; one with no record left is unknown.
async fn claim_request(
    state: &SharedState,
    request_id: String,
    tx: &TransactionData,
    sender: &MetaTxSender,
    verified: Option<VerifiedSignature>,
    session_id: &str,
) -> Result<Claimed, Failure> {
    use Failure::NotSent;
    let Some(verified) = verified else {
        let refused = ApiError::RelayerUnavailable(
            "This node does not verify meta-transaction signatures itself, so it relays no call \
             for an approval request."
                .into(),
        );
        return reconciled(state, Some(&request_id), tx, None, refused)
            .await
            .map(Claimed::Answer);
    };
    let (contract, calldata) = (&tx.params[0], &tx.params[1]);
    let inner = meta_tx_inner_call(calldata).ok_or_else(|| {
        NotSent(ApiError::InvalidTransaction(
            "Invalid transaction data. The executeMetaTransaction calldata could not be decoded."
                .into(),
        ))
    })?;
    let call_hash = auth_relays::call_hash(sender.as_str(), contract, calldata);
    let claimed = auth_relays::claim(
        &state.pool,
        &auth_relays::CallClaim {
            request_id: &request_id,
            sender: sender.as_str(),
            call: RelayedCall {
                contract,
                inner: &inner,
                chain_id: state.settings.collections_chain_id,
            },
            call_hash: &call_hash,
            token: session_id,
            verified_as: &verified.encode(),
            ceiling: chrono::TimeDelta::from_std(state.settings.relay_send_ceiling())
                .unwrap_or(chrono::TimeDelta::MAX),
        },
    )
    .await
    // Another post's claim may stand: the request's fate is unknown to this one.
    .map_err(|e| Failure::MaybeSent(ApiError::from(e)))?;
    match claimed {
        Claim::Taken { kept_until, .. } => Ok(Claimed::Taken(RequestClaim {
            request_id,
            token: session_id.to_string(),
            kept_until,
        })),
        Claim::Held(held) => held_answer(&request_id, held, &call_hash).map(Claimed::Answer),
        Claim::Missing => Err(Failure::MaybeSent(missing_request(&request_id))),
        Claim::Refused(refusal) => Err(NotSent(match refusal {
            Refusal::Expired => ApiError::InvalidTransaction(format!(
                "The approval request {request_id} expired. Nothing was sent."
            )),
            Refusal::NotTheSender => ApiError::Forbidden(format!(
                "The approval request {request_id} is not {}'s to answer.",
                sender.as_str()
            )),
            Refusal::NotTheReviewedCall => ApiError::InvalidTransaction(format!(
                "The call is not the one the approval request {request_id} reviewed."
            )),
            Refusal::Answered => ApiError::RequestAnswered(format!(
                "The approval request {request_id} was already answered. Nothing was sent."
            )),
        })),
    }
}

/// Settles the approval request's claim, if the post took one, the way the call's quota slot
/// is settled. A failed write leaves it in flight: past its ceiling it reads as unknown, and the
/// request is never relayed again.
async fn settle_claim(state: &SharedState, claim: Option<&RequestClaim>, settled: Settled<'_>) {
    let Some(claim) = claim else {
        return;
    };
    if let Err(err) =
        auth_relays::settle(&state.pool, &claim.request_id, &claim.token, settled).await
    {
        tracing::error!(
            request_id = %claim.request_id,
            ?settled,
            error = %err,
            "auth relay: could not settle the approval request's claim"
        );
    } else if !matches!(settled, Settled::Released) {
        crate::jobs::hint(
            &state.pool,
            crate::shared::notifications::wake::AUTH_OUTCOMES,
        );
    }
}

/// The reservation still counts toward the buyer's quota if recording the hash fails.
/// Preserve the observed relayer outcome because the signed transaction can still land.
///
/// For an approval request's claim and a valid hash, the confirmation, the claim's settlement
/// and the node's outcome for the app commit together ([`settle_named_sent`]).
async fn record_relay_hash(
    state: &SharedState,
    session_id: &str,
    claim: Option<&RequestClaim>,
    tx_hash: &str,
) -> bool {
    if let (Some(claim), Some(hash)) = (claim, auth_relays::tx_hash(tx_hash)) {
        return settle_named_sent(&state.pool, session_id, claim, &hash).await;
    }
    if claim.is_none() {
        super::super::recovery::record_response(&state.pool, session_id, tx_hash).await;
    }
    let committed = confirm_reservation_hash(state, session_id, tx_hash, true).await;
    settle_sent(state, claim, Some(tx_hash)).await;
    committed && claim.is_none()
}

/// Records `tx_hash`, the hash a relayer observed, on the quota reservation, which still counts
/// toward the buyer's quota if this fails.
async fn confirm_reservation_hash(
    state: &SharedState,
    session_id: &str,
    tx_hash: &str,
    accepted: bool,
) -> bool {
    match state
        .transaction
        .confirm_reservation(session_id, tx_hash, accepted)
        .await
    {
        Ok(matched) => matched,
        Err(err) => {
            tracing::error!(
                %tx_hash,
                error = %err,
                "economy: could not record the relayed transaction hash on the quota reservation"
            );
            false
        }
    }
}

/// Inline attempts of a named settlement before it is left to [`retry_named_sent`].
const SETTLE_ATTEMPTS: u32 = 3;
/// [`retry_named_sent`]'s first wait, doubled after each failed retry up to
/// [`SETTLE_RETRY_MAX`], until the claim's record may be deleted (`kept_until`).
const SETTLE_RETRY_EVERY: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_millis(50)
} else {
    std::time::Duration::from_secs(2)
};
/// The longest wait between two of [`retry_named_sent`]'s attempts.
const SETTLE_RETRY_MAX: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_millis(50)
} else {
    std::time::Duration::from_secs(30)
};
/// Counts the named settlements retried after a failed attempt, by `result`: `failed` (an
/// attempt that failed again), `settled` (one that committed) or `expired` (given up once the
/// claim's record may be deleted, with the claim unsettled).
const SETTLE_RETRIES: &str = "catalyst_auth_relay_settle_retries_total";

/// Settles an approval request's claim as sent with `hash` (a validated one) in one transaction
/// with the quota reservation's confirmation: the claim, the node's outcome for the app and the
/// reservation commit together, so a known hash is never recorded on the reservation alone.
///
/// A failed attempt is retried, first inline, then in the background ([`retry_named_sent`]),
/// until one commits or the claim's record may be deleted (`kept_until`, past the request's
/// expiry: a later post is answered from the claim until then); each retry is logged and counted
/// ([`SETTLE_RETRIES`]). Every attempt writes only this settlement: the confirmation of this
/// session's own reservation and the claim this session holds (its token), settled with the hash
/// the relayer answered it. One that finds the claim settled, or another session's, writes
/// nothing.
async fn settle_named_sent(
    pool: &sqlx::PgPool,
    session_id: &str,
    claim: &RequestClaim,
    hash: &str,
) -> bool {
    // A provider response is independent of the final multi-table write.
    // Retain its validated result if that write or this process fails.
    let checkpoint = ClaimRef {
        pool,
        request_id: &claim.request_id,
        token: &claim.token,
    };
    if !matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            checkpoint.save(Evidence::Accepted(hash))
        )
        .await,
        Ok(Ok(()))
    ) {
        tracing::warn!(request_id = %claim.request_id, "could not checkpoint an observed approval result");
    }
    for attempt in 0..SETTLE_ATTEMPTS {
        match try_settle_named_sent(pool, session_id, claim, hash).await {
            Ok(committed) => {
                if attempt > 0 {
                    settle_retried(claim, "settled");
                }
                return committed;
            }
            Err(err) => {
                tracing::warn!(
                    request_id = %claim.request_id,
                    attempt,
                    error = %err,
                    "auth relay: settling a sent approval request failed; retrying"
                );
                if attempt > 0 {
                    settle_retried(claim, "failed");
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50 << attempt)).await;
    }
    let (pool, session_id, hash) = (pool.clone(), session_id.to_string(), hash.to_string());
    let claim = RequestClaim {
        request_id: claim.request_id.clone(),
        token: claim.token.clone(),
        kept_until: claim.kept_until,
    };
    tokio::spawn(async move { retry_named_sent(pool, session_id, claim, hash).await });
    false
}

/// [`settle_named_sent`]'s background retries, every [`SETTLE_RETRY_EVERY`] doubling up to
/// [`SETTLE_RETRY_MAX`], until the claim's record may be deleted (`kept_until`).
async fn retry_named_sent(
    pool: sqlx::PgPool,
    session_id: String,
    claim: RequestClaim,
    hash: String,
) {
    let deadline = claim.kept_until;
    #[cfg(test)]
    let deadline = failpoint::deadline(&claim.request_id).unwrap_or(deadline);
    let mut attempt = SETTLE_ATTEMPTS;
    let mut wait = SETTLE_RETRY_EVERY;
    loop {
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(SETTLE_RETRY_MAX);
        if chrono::Utc::now().naive_utc() > deadline {
            settle_retried(&claim, "expired");
            tracing::error!(
                request_id = %claim.request_id,
                %hash,
                attempts = attempt,
                "auth relay: the claim's record may be deleted before its sent call could be settled"
            );
            return;
        }
        match try_settle_named_sent(&pool, &session_id, &claim, &hash).await {
            Ok(_) => {
                settle_retried(&claim, "settled");
                tracing::info!(
                    request_id = %claim.request_id,
                    attempt,
                    "auth relay: settled a sent approval request on a retry"
                );
                return;
            }
            Err(err) => {
                settle_retried(&claim, "failed");
                tracing::warn!(
                    request_id = %claim.request_id,
                    attempt,
                    error = %err,
                    "auth relay: settling a sent approval request failed again; retrying"
                );
            }
        }
        attempt += 1;
    }
}

/// Counts a retried settlement of `claim` ([`SETTLE_RETRIES`]).
fn settle_retried(claim: &RequestClaim, result: &'static str) {
    dcl_metrics::counter!(SETTLE_RETRIES, "result" => result).increment(1);
    #[cfg(test)]
    failpoint::record(&claim.request_id, result);
    #[cfg(not(test))]
    let _ = claim;
}

async fn try_settle_named_sent(
    pool: &sqlx::PgPool,
    session_id: &str,
    claim: &RequestClaim,
    hash: &str,
) -> sqlx::Result<bool> {
    let mut settlement =
        auth_relays::begin_settlement(pool, &claim.request_id, &claim.token).await?;
    let owned = settlement.owns_unsettled();
    let matched = confirm_reservation_with(settlement.conn(), session_id, hash, true).await?;
    // A failure between the confirmation and the settlement drops the transaction: neither
    // commits.
    #[cfg(test)]
    if failpoint::fails(&claim.request_id) {
        return Err(sqlx::Error::PoolTimedOut);
    }
    settlement.finish(Settled::Sent(hash)).await?;
    crate::jobs::hint(pool, crate::shared::notifications::wake::AUTH_OUTCOMES);
    Ok(owned && matched)
}

#[derive(sqlx::FromRow)]
struct DueQueues {
    named: bool,
    unnamed: bool,
    replay: bool,
}

impl DueQueues {
    const ALL: Self = Self {
        named: true,
        unnamed: true,
        replay: true,
    };
}

#[derive(Clone, Copy)]
enum Probe {
    All,
    AfterNamed,
}

impl Probe {
    async fn read(
        self,
        state: &SharedState,
        ctx: &crate::jobs::JobContext,
    ) -> anyhow::Result<DueQueues> {
        // Include checkout in the budget. The fallback must still be able
        // to use the pool when the worker has only a single connection.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(500);
        let poll = async {
            // A checkout timeout also consumes the poll budget and triggers fallback.
            metrics::recovery_check(match self {
                Self::All => "probe",
                Self::AfterNamed => "remaining",
            });
            let conn = tokio::time::timeout_at(deadline, state.pool.acquire())
                .await
                .map_err(|_| sqlx::Error::PoolTimedOut)??;
            self.query(conn, deadline).await
        };
        Ok(ctx.interruptible(poll).await?.unwrap_or_else(|error| {
            tracing::warn!(%error, "relay queue poll failed, checking remaining queues");
            DueQueues::ALL
        }))
    }

    async fn query(
        self,
        mut conn: sqlx::pool::PoolConnection<sqlx::Postgres>,
        deadline: tokio::time::Instant,
    ) -> sqlx::Result<DueQueues> {
        // Send the local limits and the read in one simple-query message.
        // PostgreSQL rolls both settings back at the end of this implicit
        // transaction, even if the client disconnects during a migration.
        static SQL: LazyLock<[String; 2]> = LazyLock::new(|| {
            [recovery::DUE_SQL, "false"].map(|named| {
                format!(
                    "SET LOCAL lock_timeout = '400ms';
                 SET LOCAL statement_timeout = '450ms';
                 SELECT {named} AS named,
                    EXISTS (SELECT 1 FROM economy.relay_recovery
                            WHERE next_attempt <= timezone('UTC', now())) AS unnamed,
                    EXISTS (SELECT 1 FROM economy.relay_requests
                            WHERE expires_at <= timezone('UTC', now())) AS replay",
                )
            })
        });
        let statement = match self {
            Self::All => &SQL[0],
            Self::AfterNamed => &SQL[1],
        };
        let poll = sqlx::raw_sql(statement.as_str()).fetch_all(&mut *conn);
        match tokio::time::timeout_at(deadline, poll).await {
            Ok(result) => {
                let row = result?.pop().ok_or(sqlx::Error::RowNotFound)?;
                sqlx::FromRow::from_row(&row)
            }
            Err(_) => {
                conn.close_on_drop();
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "relay queue poll exceeded its client deadline",
                )
                .into())
            }
        }
    }
}

/// Resume only the database side of a relay. A full page goes straight
/// back to the claims on the next pass, bypassing the idle poll.
pub(crate) async fn recover_approvals(
    state: &SharedState,
    ctx: &crate::jobs::JobContext,
    catch_up: &AtomicBool,
) -> anyhow::Result<std::time::Duration> {
    use std::time::Duration;
    let due = if catch_up.swap(false, Ordering::Relaxed) {
        DueQueues::ALL
    } else {
        Probe::All.read(state, ctx).await?
    };
    let pending = if due.named {
        let providers = state
            .transaction
            .recovery_providers(state.settings.collections_chain_id);
        metrics::recovery_check("named");
        recovery::take_due(&state.pool, providers).await?
    } else {
        Vec::new()
    };
    for item in &pending {
        metrics::recovery_claim("named", item.claimed_at);
    }
    let mut unresolved = 0;
    let mut oldest = 0;
    for item in &pending {
        let attempt = async {
            let Some(hash) = state.transaction.recovery_hash(item).await else {
                return Ok(false);
            };
            let mut settlement =
                auth_relays::begin_settlement(&state.pool, &item.request_id, &item.token).await?;
            if !settlement.owns_unsettled() || !item.current(&mut settlement).await? {
                return Ok(true);
            }
            if !confirm_reservation_with(settlement.conn(), &item.token, &hash, true).await? {
                // E.g. a terminal OZ failure already consumed the reservation.
                item.retire(settlement).await?;
                return Ok(true);
            }
            settlement.finish(Settled::Sent(&hash)).await?;
            crate::jobs::hint(
                &state.pool,
                crate::shared::notifications::wake::AUTH_OUTCOMES,
            );
            Ok::<_, sqlx::Error>(true)
        };
        let result = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => break,
            result = tokio::time::timeout(Duration::from_secs(4), attempt) => result,
        };
        if !matches!(result, Ok(Ok(true))) {
            unresolved += 1;
            let age = (chrono::Utc::now().naive_utc() - item.claimed_at).num_seconds();
            oldest = oldest.max(age);
            if item.attempts == 1 || item.attempts % 10 == 0 {
                tracing::warn!(request_id = %item.request_id, age, attempts = item.attempts, "approval settlement unresolved, will retry without sending");
            }
        }
    }
    // Work can become due during provider reads. Refresh both negative
    // hints together after a sparse named claim. Busy passes and failed
    // probes keep checking the remaining queues directly.
    let remaining = if pending.is_empty() {
        due
    } else if pending.len() < recovery::LIMIT && !due.unnamed && !due.replay {
        Probe::AfterNamed.read(state, ctx).await?
    } else {
        DueQueues::ALL
    };
    let extra = if remaining.unnamed {
        metrics::recovery_check("unnamed");
        super::super::recovery::recover(state, ctx).await?
    } else {
        0
    };
    let sweep_full = if remaining.replay || extra > 0 {
        metrics::recovery_check("sweep");
        super::super::replay::sweep(&state.pool).await?
    } else {
        false
    };
    ctx.progress(format!(
        "checked {}, unresolved {unresolved}, oldest unresolved {oldest}s, unnamed claimed {extra}",
        pending.len()
    ));
    let full = pending.len() == recovery::LIMIT || extra == recovery::LIMIT || sweep_full;
    catch_up.store(full, Ordering::Relaxed);
    Ok(Duration::from_secs(if full { 1 } else { 15 }))
}

/// Transient settlement failures a test injects, per approval request.
#[cfg(test)]
pub(crate) mod failpoint {
    use std::collections::HashMap;
    use std::sync::Mutex;

    static FAILURES: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);

    /// Fails the next `times` settlements of `request_id` (0 heals it).
    pub(crate) fn fail_settlements(request_id: &str, times: usize) {
        FAILURES
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(request_id.to_string(), times);
    }

    static DEADLINES: Mutex<Option<HashMap<String, chrono::NaiveDateTime>>> = Mutex::new(None);

    /// Ends the background retries of `request_id`'s settlement at `deadline` (UTC) instead of
    /// the claim's `kept_until`, an hour or more away.
    pub(crate) fn retry_until(request_id: &str, deadline: chrono::NaiveDateTime) {
        DEADLINES
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(request_id.to_string(), deadline);
    }

    pub(super) fn deadline(request_id: &str) -> Option<chrono::NaiveDateTime> {
        DEADLINES
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|deadlines| deadlines.get(request_id).copied())
    }

    static RESULTS: Mutex<Vec<(String, &'static str)>> = Mutex::new(Vec::new());

    /// The retry results counted for `request_id`, in order.
    pub(crate) fn retry_results(request_id: &str) -> Vec<&'static str> {
        RESULTS
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| id == request_id)
            .map(|(_, result)| *result)
            .collect()
    }

    pub(super) fn record(request_id: &str, result: &'static str) {
        RESULTS
            .lock()
            .unwrap()
            .push((request_id.to_string(), result));
    }

    pub(super) fn fails(request_id: &str) -> bool {
        let mut failures = FAILURES.lock().unwrap();
        match failures
            .get_or_insert_with(HashMap::new)
            .get_mut(request_id)
        {
            Some(left) if *left > 0 => {
                *left -= 1;
                true
            }
            _ => false,
        }
    }
}

/// Settles the claim as sent with `answer`, the hash a relayer answered, when it is one
/// (32 bytes, [`auth_relays::tx_hash`]); as unknown otherwise: a malformed or missing hash
/// names no transaction, though one may have gone out.
async fn settle_sent(state: &SharedState, claim: Option<&RequestClaim>, answer: Option<&str>) {
    match answer.and_then(auth_relays::tx_hash) {
        Some(hash) => settle_claim(state, claim, Settled::Sent(&hash)).await,
        None => settle_claim(state, claim, Settled::Unknown).await,
    }
}

/// A failed send or forward: the slot is released, and the answer says nothing was sent, only
/// for an error that proves it (`reservation_disposition`). An approval request's claim follows
/// the slot: released with it, kept as unknown otherwise.
///
/// A relayer that gave up on a transaction it broadcast (`BroadcastFailed`: failed, canceled or
/// expired, with its hash) reports a failure, not a sent call: the slot keeps the hash it
/// observed, and the claim ends unknown, so the request is never relayed again and the app is
/// told its fate is unknown, never that hash as its result.
async fn failed_send(
    state: &SharedState,
    session_id: &str,
    sender: &MetaTxSender,
    claim: Option<&RequestClaim>,
    err: ApiError,
) -> Failure {
    if let ApiError::BroadcastFailed { tx_hash, .. } = &err {
        confirm_reservation_hash(state, session_id, tx_hash, false).await;
        settle_claim(state, claim, Settled::Unknown).await;
        return Failure::MaybeSent(err);
    }
    match reservation_disposition(&err) {
        ReservationDisposition::Release => {
            let first = release_quota_slot(state, session_id, sender).await;
            settle_claim(state, claim, Settled::Released).await;
            if claim.is_some() || first {
                Failure::NotSent(err)
            } else {
                Failure::MaybeSent(err)
            }
        }
        ReservationDisposition::Keep => {
            settle_claim(state, claim, Settled::Unknown).await;
            Failure::MaybeSent(err)
        }
    }
}

/// Forwards to the upstream relay. Its answer passes through as it is: whatever its status, it is
/// never evidence from this relay that nothing was sent. Only a forward that never reached the
/// upstream (`RelayerUnavailable`) is answered as not sent.
async fn forward_upstream(
    state: &SharedState,
    upstream: &UpstreamForwarder,
    headers: &HeaderMap,
    body: &[u8],
    sender: &MetaTxSender,
    session_id: &str,
    claim: Option<&RequestClaim>,
) -> Result<Response, Failure> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());

    super::super::metrics::dispatch("upstream", "started");
    let started = std::time::Instant::now();
    let forwarded = match upstream.forward(body, content_type).await {
        Ok(f) => {
            super::super::metrics::dispatch_finished(
                "upstream",
                if f.is_success() {
                    "response_ok"
                } else {
                    "response_error"
                },
                started.elapsed(),
            );
            f
        }
        Err(err) => {
            super::super::metrics::dispatch_finished("upstream", "error", started.elapsed());
            return Err(failed_send(state, session_id, sender, claim, err).await);
        }
    };

    // A 2xx response alone does not prove a broadcast. Use the same validated
    // result for the checkpoint, the quota reservation and any named claim.
    if let Some(hash) = forwarded
        .relayed_hash()
        .as_deref()
        .and_then(auth_relays::tx_hash)
    {
        record_relay_hash(state, session_id, claim, &hash).await;
    } else if forwarded.is_success() {
        tracing::warn!(
            session_id = %session_id,
            user_address = %sender.as_str(),
            "upstream 2xx response lacks a confirmed transaction hash, keeping the quota slot"
        );
        settle_claim(state, claim, Settled::Unknown).await;
    } else if refunds_quota_slot(forwarded.status()) {
        release_quota_slot(state, session_id, sender).await;
        settle_claim(state, claim, Settled::Released).await;
    } else {
        settle_claim(state, claim, Settled::Unknown).await;
    }

    Ok(forwarded.into_response())
}

/// Whether a non-2xx upstream status proves the transaction was never
/// broadcast, so the quota slot can be refunded. This is the relay's own
/// quota decision; the answer passes through unchanged and is never marked
/// `not_sent` for a client. The evidence for a 4xx is
/// the transactions-server's own code, as inspected at
/// `decentraland/transactions-server@8b9549bbe51a8bf14da5efbe0847da18e9b208bd`
/// (`sendTransaction` in `src/controllers/handlers.ts`, the OpenZeppelin port
/// in `src/ports/openzeppelin/components.ts`): it answers a 4xx only for
/// validation, quota and rate limits, and for a relayer that created no
/// transaction (a 400/422 to the submission, or a terminal status whose
/// `hash` is `null`). It reports a failure after a submission (a terminal
/// status with a hash, a timeout) as a 5xx. That covers the transactions-server
/// itself, not a 4xx from an intermediary in front of it. Every 5xx is
/// indeterminate: the upstream sits behind Cloudflare, so 502/504 and
/// Cloudflare's own 522/524 arrive after the request reached the intermediary,
/// and even a 500/503 can be emitted by the origin after it already submitted
/// the transaction. A kept slot merely ages out of the 24h quota window; a
/// false refund breaks the daily-quota invariant, so every 5xx keeps the slot.
/// So do a 408 and a 499 (`a_hop_gave_up`): a proxy can answer either after it
/// forwarded the request, and the status does not say who answered.
fn refunds_quota_slot(status: u16) -> bool {
    (400..500).contains(&status) && !crate::evm::relayer::a_hop_gave_up(status)
}

async fn release_quota_slot(state: &SharedState, session_id: &str, sender: &MetaTxSender) -> bool {
    match state.transaction.release_reservation(session_id).await {
        Ok(first) => first,
        Err(release_err) => {
            tracing::error!(
                session_id = %session_id,
                user_address = %sender.as_str(),
                error = %release_err,
                "failed to release reservation after a pre-broadcast failure"
            );
            false
        }
    }
}

pub async fn get_user_transactions(
    State(state): State<SharedState>,
    Path(user_address): Path<String>,
) -> Result<Json<Vec<TransactionRow>>, ApiError> {
    let rows = state
        .transaction
        .get_by_user_address(&user_address.to_lowercase())
        .await?;
    Ok(Json(rows))
}

#[cfg(test)]
mod tests {
    use super::{Probe, refunds_quota_slot};
    use tokio::time::{Duration, Instant};

    #[tokio::test]
    async fn only_the_first_owned_commit_can_offer_a_purchase() {
        use super::{RequestClaim, failpoint, settle_named_sent, try_settle_named_sent};
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        for (n, owner, reserve) in [(1, "ours", true), (2, "other", true), (3, "ours", false)] {
            let hash = format!("0x{n:064x}");
            let id = uuid::Uuid::new_v4().to_string();
            let at = crate::evm::now();
            let until = at + chrono::TimeDelta::minutes(5);
            let session = format!("ours{n}");
            let claim = RequestClaim {
                request_id: id.clone(),
                token: session.clone(),
                kept_until: until,
            };
            sqlx::query("INSERT INTO explore_api.auth_requests(request_id,method,params,sender,code,challenge,created_at,expiration,requires_validation,status)
                VALUES($1,'eth_sendTransaction','[]','sender',1,'c',$2,$3,false,'pending')")
                .bind(&id).bind(at).bind(until).execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO explore_api.auth_request_relays(request_id,call_hash,reviewed_call,verified_as,token,state,claimed_at,in_flight_until)
                VALUES($1,'call','reviewed','verified',$2,'in_flight',$3,$4)")
                .bind(&id).bind(format!("{owner}{n}")).bind(at).bind(until).execute(&pool).await.unwrap();
            if reserve {
                sqlx::query("INSERT INTO economy.transactions(user_address,session_id,chain_id,contract_address) VALUES ('sender',$1,137,'contract')")
                    .bind(&session).execute(&pool).await.unwrap();
            }
            if n == 1 {
                failpoint::fail_settlements(&id, 1);
                assert!(settle_named_sent(&pool, &session, &claim, &hash).await);
                assert_eq!(failpoint::retry_results(&id), ["settled"]);
            }
            assert!(
                !try_settle_named_sent(&pool, &session, &claim, &hash)
                    .await
                    .unwrap()
            );
            let saved = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT FROM economy.transactions WHERE tx_hash=$1)",
            )
            .bind(&hash)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(saved, reserve);
        }
    }

    #[tokio::test]
    async fn queue_poll_times_out_on_the_server_and_restores_the_worker_session() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut migration = pool.begin().await.unwrap();
        let session = || {
            sqlx::query_as::<_, (i32, String, String)>(
            "SELECT pg_backend_pid(), current_setting('lock_timeout'), current_setting('statement_timeout')",
        ).fetch_one(&pool)
        };
        let before = session().await.unwrap();
        let probe = || async {
            Probe::All
                .query(
                    pool.acquire().await.unwrap(),
                    Instant::now() + Duration::from_secs(10),
                )
                .await
        };
        probe().await.unwrap();
        assert_eq!(session().await.unwrap(), before);
        sqlx::query("LOCK TABLE economy.relay_requests IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *migration)
            .await
            .unwrap();
        let error = probe().await.err().expect("lock timeout");
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("55P03")
        );
        assert_eq!(session().await.unwrap(), before);
        migration.rollback().await.unwrap();
    }

    #[tokio::test]
    async fn a_client_timeout_discards_the_connection_with_an_unfinished_queue_poll() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut migration = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE economy.relay_requests IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *migration)
            .await
            .unwrap();
        let mut worker = pool.acquire().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *worker)
            .await
            .unwrap();
        let error = Probe::AfterNamed
            .query(worker, Instant::now())
            .await
            .err()
            .expect("client deadline");
        assert!(matches!(error, sqlx::Error::Io(e) if e.kind() == std::io::ErrorKind::TimedOut));
        let next: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_ne!(pid, next);
        migration.rollback().await.unwrap();
    }

    #[test]
    fn a_4xx_upstream_status_refunds_the_quota_slot_except_a_timeout_or_a_dropped_request() {
        for status in [400u16, 404, 422, 429] {
            assert!(
                refunds_quota_slot(status),
                "{status} is a pre-broadcast rejection and refunds the slot"
            );
        }
        for status in [408u16, 499, 500, 501, 502, 503, 504, 520, 522, 524] {
            assert!(
                !refunds_quota_slot(status),
                "{status} is broadcast-indeterminate and keeps the slot"
            );
        }
    }
}
