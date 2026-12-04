//! This fixture uses two independent network paths. Catalyst's voice room service points to
//! CE2E_VOICE_CONTROL_FRONT, where this test relays requests. SDKs and provider observations
//! use the dedicated voice deployment directly. The fixture's restart command restarts Catalyst.
//!
//! Set CE2E_STACK to an isolated loopback stack. Set its api to Catalyst, its
//! moderator_token_env to the name of the fixture's COMMS_GATEKEEPER_AUTH_TOKEN variable,
//! and [livekit] to the dedicated voice server and the freshly built Explorer harness-util.
//! Configure VOICE_LIVEKIT_API_HOST on the primary and successor with the test relay address.
//! Both processes must enable social writes and share PostgreSQL, NATS, the lease namespace and
//! voice settings. Enable job leases, configure the primary as a fleet worker and the successor
//! with FLEET_JOBS_ENABLED=false and COMMS_CLEANUP_STANDBY=true. Configure
//! restart_command to stop the original process, start its eligible successor and wait for HTTP
//! readiness. Omit LiveKit webhooks in this fixture to exercise recovery through the leased sweep.
//! Run `cargo test -p catalyst-comms-e2e --test voice_teardown_live -- --ignored --nocapture`.
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context as _, Result, ensure};
use catalyst_comms_e2e::engine::expect::expect_async;
use catalyst_comms_e2e::engine::{Ctx, expect_or};
use catalyst_comms_e2e::fault::FaultLink;
use catalyst_comms_e2e::livekit::{JoinOptions, LiveKitJoin, RoomService};
use catalyst_comms_e2e::scenarios::connections::restart_command;
use catalyst_comms_e2e::stack::{Stack, is_loopback_host};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use url::Url;

const WAIT: Duration = Duration::from_secs(30);

struct Calls {
    http: Client,
    endpoint: Url,
    token: String,
    parties: [String; 2],
}

impl Calls {
    async fn start(&self, id: &str) -> Result<reqwest::Response> {
        Ok(self
            .http
            .post(self.endpoint.clone())
            .bearer_auth(&self.token)
            .json(&json!({"room_id": id, "user_addresses": self.parties}))
            .send()
            .await?)
    }

    async fn end(&self, id: &str) -> Result<reqwest::Response> {
        let mut url = self.endpoint.clone();
        url.path_segments_mut()
            .map_err(|()| anyhow::anyhow!("invalid endpoint"))?
            .push(id);
        Ok(self
            .http
            .delete(url)
            .bearer_auth(&self.token)
            .json(&json!({"address": self.parties[0]}))
            .send()
            .await?)
    }

    async fn join(
        &self,
        ctx: &Ctx,
        actor: &str,
        grants: &Value,
        party: usize,
        mic: bool,
    ) -> Result<LiveKitJoin> {
        let grant = grants[&self.parties[party]]["connection_url"]
            .as_str()
            .context("missing grant")?;
        let options = JoinOptions {
            publish_microphone: mic,
            ..Default::default()
        };
        LiveKitJoin::start(ctx, actor, grant, options).await
    }
}

async fn event(ctx: &Ctx, actor: &str, kind: &str) -> Result<Value> {
    expect_or(ctx, kind, WAIT, || {
        ctx.timeline()
            .snapshot()
            .into_iter()
            .find(|e| e.actor == actor && e.kind == kind)
            .map(|e| e.detail)
            .ok_or_else(|| format!("{actor} has not reported {kind}"))
    })
    .await
}

#[tokio::test]
#[ignore = "isolated Catalyst restart fixture and strict voice LiveKit required"]
async fn closed_grants_stay_closed_and_redial_succeeds_after_worker_recovery() -> Result<()> {
    let stack = Stack::load(Path::new(&std::env::var("CE2E_STACK")?))?;
    let ctx = Ctx::new(
        Arc::new(stack),
        &format!("voice{}", std::process::id()),
        "voice-teardown",
        0,
        1,
        std::env::temp_dir().join("comms-e2e-tests"),
    );
    let stack = ctx.stack();
    let api = stack.api.as_ref().context("missing local API")?;
    let provider = &stack
        .livekit
        .as_ref()
        .context("missing dedicated voice provider")?
        .url;
    for url in [api, provider] {
        ensure!(
            url.host_str().is_some_and(is_loopback_host),
            "restart fixture must use loopback"
        );
    }
    let front: SocketAddr = std::env::var("CE2E_VOICE_CONTROL_FRONT")?.parse()?;
    let real: SocketAddr = provider
        .socket_addrs(|| None)?
        .into_iter()
        .next()
        .context("no voice endpoint")?;
    ensure!(
        front.ip().is_loopback() && real.ip().is_loopback(),
        "invalid fixture relay"
    );
    let link = FaultLink::tcp(&ctx, "voice control", front, real).await?;
    let service = RoomService::new(stack)?;
    let calls = Calls {
        http: Client::builder()
            .timeout(WAIT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        endpoint: api.join("/comms-gatekeeper/private-voice-chat")?,
        token: stack.secret(
            stack
                .moderator_token_env
                .as_deref()
                .context("name the test service token")?,
        )?,
        parties: [ctx.identity(0).address(), ctx.identity(1).address()],
    };
    // Both UUIDs are unique to this run's test identities.
    let id = |party: usize| {
        let hex = &calls.parties[party][2..];
        format!(
            "{}-{}-4{}-8{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..15],
            &hex[15..18],
            &hex[18..30]
        )
    };
    let old_id = id(0);
    let new_id = id(1);
    let grants = calls
        .start(&old_id)
        .await?
        .error_for_status()?
        .json()
        .await?;
    let old = calls.join(&ctx, "old caller", &grants, 0, false).await?;
    let old_name = old.view().room.context("no old room name")?;
    let old_sid = service
        .rooms()
        .await?
        .into_iter()
        .find(|r| r.name == old_name)
        .context("old room missing")?
        .sid;

    old.command("watch-closure").await?;
    let armed = event(&ctx, old.name(), "watching_closure").await?;
    if armed["refreshed"] != true {
        service
            .rename_participant(&old_name, &calls.parties[0], "refresh fixture")
            .await?;
        event(&ctx, old.name(), "token_refreshed").await?;
    }

    // Keep media up. Closing the test-owned control port makes every new DeleteRoom fail too.
    drop(link);
    let closed = calls.end(&old_id).await?;
    ensure!(
        closed.status() == StatusCode::CONFLICT,
        "end returned {}",
        closed.status()
    );
    ensure!(
        service.rooms().await?.iter().any(|r| r.sid == old_sid),
        "old media must still exist"
    );
    ensure!(
        calls.start(&new_id).await?.status() == StatusCode::CONFLICT,
        "fresh ID while ending"
    );
    let status =
        tokio::time::timeout(Duration::from_secs(120), restart_command(stack)?.status()).await??;
    ensure!(status.success(), "Catalyst restart failed");
    ensure!(
        calls.start(&old_id).await?.status() == StatusCode::CONFLICT,
        "same ID after restart"
    );
    ensure!(
        calls.start(&new_id).await?.status() == StatusCode::CONFLICT,
        "fresh ID after restart"
    );
    let _restored = FaultLink::tcp(&ctx, "restored voice control", front, real).await?;

    expect_async(
        &ctx,
        "standby retires the old room",
        Duration::from_secs(150),
        Duration::from_millis(250),
        || async {
            let rooms = service.rooms().await.map_err(|e| e.to_string())?;
            if rooms.iter().any(|r| r.name == old_name) {
                Err("old room still active".to_owned())
            } else {
                Ok(())
            }
        },
    )
    .await?;
    ensure!(event(&ctx, old.name(), "disconnected").await?["reason"] == "ROOM_DELETED");
    let redial = expect_async(
        &ctx,
        "caller can redial",
        WAIT,
        Duration::from_millis(100),
        || async {
            let res = calls.start(&new_id).await.map_err(|e| e.to_string())?;
            if res.status() == StatusCode::CONFLICT {
                return Err("ending".to_owned());
            }
            res.error_for_status()
                .map_err(|e| format!("fatal: {e}"))?
                .json()
                .await
                .map_err(|e| e.to_string())
        },
    )
    .await?;
    let listener = calls.join(&ctx, "new listener", &redial, 1, false).await?;
    listener.command("watch-audio").await?;
    event(&ctx, listener.name(), "watching_audio").await?;
    let _speaker = calls.join(&ctx, "new caller", &redial, 0, true).await?;
    let track = event(&ctx, listener.name(), "track_subscribed").await?;
    ensure!(track["source"] == "microphone" && track["identity"] == calls.parties[0]);
    let frame = event(&ctx, listener.name(), "audio_frame").await?;
    ensure!(frame["identity"] == calls.parties[0] && frame["samples"].as_u64().unwrap_or(0) > 0);
    old.command("verify-closed").await?;
    let checked = event(&ctx, old.name(), "closure_checked").await?;
    ensure!(
        checked["original_rejected"] == true && checked["refreshed_rejected"] == true,
        "provider must reject both old grants while the replacement is active"
    );
    let new_name = listener.view().room.context("no redial room")?;
    let rooms = service.rooms().await?;
    ensure!(old_name != new_name && rooms.iter().all(|r| r.name != old_name));
    let new_room = rooms
        .iter()
        .find(|r| r.name == new_name)
        .context("redial room missing")?;
    ensure!(
        !old_sid.is_empty() && !new_room.sid.is_empty() && new_room.sid != old_sid,
        "redial must have a distinct LiveKit SID"
    );
    expect_async(
        &ctx,
        "both callers present in the new room",
        WAIT,
        Duration::from_millis(100),
        || async {
            let members = service
                .participants(&new_name)
                .await
                .map_err(|e| e.to_string())?;
            if members.len() == 2
                && calls
                    .parties
                    .iter()
                    .all(|who| members.iter().any(|p| &p.identity == who))
            {
                Ok(())
            } else {
                Err(format!("LiveKit listed {members:?}"))
            }
        },
    )
    .await?;
    calls.end(&new_id).await?.error_for_status()?;
    eprintln!(
        "Closed {old_sid}. Both stale grants received the provider's missing-room response. \
         The two redialed participants joined {} and delivered {} audio samples.",
        new_room.sid, frame["samples"],
    );
    Ok(())
}
