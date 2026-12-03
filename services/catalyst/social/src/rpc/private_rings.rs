//! Repairs missed incoming calls on the replica holding each private subscription.
use super::{
    context::Context, drpc::stream_protocol::DeliveryGuard, proto::v2::*, pubsub::RingClaim,
};
use crate::comms::gatekeeper::bus::NatsBus;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};
use uuid::Uuid;

const PAGE: usize = 256;
const PAGE_DELAY: Duration = Duration::from_millis(25);
pub(super) const CATCH_UP_COOLDOWN: Duration = Duration::from_secs(1);
const SQL_DEADLINE: Duration = Duration::from_secs(1);

pub(super) fn recovery_window(ctx: &Context) -> Duration {
    let lifetime_ms = ctx.voice_settings().private_voice_chat_expiration_ms;
    Duration::from_millis(u64::try_from(lifetime_ms).unwrap_or_default())
}

pub(super) async fn reconcile(ctx: &Context, bus: &dyn NatsBus, catch_up: &Notify) {
    let Some(budget) = ctx.pubsub().ring_budget() else {
        return std::future::pending().await;
    };
    loop {
        catch_up.notified().await;
        // A readiness revision can finish on the same connection without
        // another restoration notice. Keep this pass for the call lifetime.
        let _ = tokio::time::timeout(
            recovery_window(ctx),
            recover_subscriptions(ctx, bus, budget),
        )
        .await;
        // A burst during a pass leaves at most one more pass waiting.
        tokio::time::sleep(CATCH_UP_COOLDOWN).await;
    }
}

async fn recover_subscriptions(ctx: &Context, bus: &dyn NatsBus, budget: &Semaphore) {
    let through = ctx.pubsub().last_private_subscription();
    let mut after = 0;
    loop {
        let page = ctx.pubsub().private_subscription_page(after, through, PAGE);
        let Some((last, _)) = page.last() else { return };
        let next = (page.len() == PAGE && *last < through).then_some(*last);
        super::fanout::wait_for_ready(bus).await;
        let addresses: Vec<_> = page.iter().map(|(_, sub)| sub.address.as_str()).collect();
        let query = sqlx::query_as::<_, (Uuid, String, String)>(
            "SELECT DISTINCT ON (callee_address) id, caller_address, callee_address
             FROM social.private_voice_chats c WHERE callee_address = ANY($1)
               AND EXTRACT(EPOCH FROM ((statement_timestamp() AT TIME ZONE 'UTC') - c.created_at)) * 1000 < $2::bigint
               AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id)
             ORDER BY callee_address, created_at DESC, id"
        ).bind(&addresses).bind(ctx.voice_settings().private_voice_chat_expiration_ms).fetch_all(ctx.db().pool());
        let read = async {
            let _slot = budget.acquire().await.expect("ring budget stays open");
            if bus.is_ready() {
                query.await.map(Some)
            } else {
                Ok(None)
            }
        };
        let result = tokio::time::timeout(SQL_DEADLINE, read).await;
        if matches!(result, Ok(Ok(None))) || !bus.is_ready() {
            // Retry the same registration page after the ready fence returns.
            continue;
        }
        if let Ok(Ok(Some(calls))) = result {
            let calls: HashMap<_, _> = calls
                .into_iter()
                .map(|(id, caller, callee)| {
                    (
                        callee,
                        PrivateVoiceChatUpdate {
                            call_id: id.to_string(),
                            caller: Some(User { address: caller }),
                            status: PrivateVoiceChatStatus::VoiceChatRequested as i32,
                            ..Default::default()
                        },
                    )
                })
                .collect();
            for (_, subscription) in page {
                if let Some(update) = calls.get(&subscription.address) {
                    subscription.recover(update);
                }
            }
        }
        let Some(next) = next else { return };
        after = next;
        tokio::time::sleep(PAGE_DELAY).await;
    }
}

/// A failed or busy SQL read suppresses this attempt. Once the writer drops the
/// reservation, a later pass can offer the same still-pending call again.
pub(super) fn delivery_guard(
    ctx: &Context,
    callee: &str,
    update: &PrivateVoiceChatUpdate,
    claim: &Arc<RingClaim>,
) -> DeliveryGuard {
    let ctx = ctx.clone();
    let callee = callee.to_lowercase();
    let id = Uuid::parse_str(&update.call_id).expect("guarded call id");
    let claim = claim.clone();
    Arc::new(move || {
        let ctx = ctx.clone();
        let callee = callee.clone();
        let claim = claim.clone();
        Box::pin(async move {
            Ok(matches!(
                tokio::time::timeout(SQL_DEADLINE, claim_pending(&ctx, &callee, id, &claim)).await,
                Ok(Ok(true))
            ))
        })
    })
}

async fn claim_pending(
    ctx: &Context,
    callee: &str,
    id: Uuid,
    claim: &RingClaim,
) -> sqlx::Result<bool> {
    if !claim.is_current() {
        return Ok(false);
    }
    let Some(budget) = ctx.pubsub().ring_budget() else {
        return Ok(false);
    };
    let _slot = budget.acquire().await.expect("ring budget stays open");
    let mut tx = ctx.db().pool().begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        .execute(&mut *tx)
        .await?;
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM social.private_voice_chats WHERE id=$1 AND callee_address=$2 FOR SHARE SKIP LOCKED",
    ).bind(id).bind(callee).fetch_optional(&mut *tx).await?;
    if locked.is_none() {
        return Ok(false);
    }
    // A fresh statement sees the participants inserted by a just-finished accept.
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM social.private_voice_chats c WHERE c.id=$1
           AND EXTRACT(EPOCH FROM ((statement_timestamp() AT TIME ZONE 'UTC') - c.created_at)) * 1000 < $2::bigint
           AND NOT EXISTS(SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id))"
    ).bind(id).bind(ctx.voice_settings().private_voice_chat_expiration_ms).fetch_one(&mut *tx).await?;
    // Record the local handoff under the same row lock as end, reject and accept.
    // Dropping the read-only transaction releases its lock without awaiting socket I/O.
    Ok(pending && claim.deliver())
}
