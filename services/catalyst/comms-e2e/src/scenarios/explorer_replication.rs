//! A live native Explorer A/B measurement for networking changes. Both actors run the
//! production movement paths. The tool measures the client's actual Pulse datagrams and
//! lag-aligns the observed transform to the source transform.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use super::explorer::{move_over, pulse_alive, wallet_seed_for};
use anyhow::{Context, Result, anyhow, ensure};
use catalyst_comms::pulse::interest::DEFAULT_AOI_TIER0_RADIUS;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::casts::usize_f64;
use crate::engine::{Ctx, Needs, Scenario, Transport, expect_async, holds_for_async};
use crate::explorer::{Explorer, ExplorerOptions, Fronts, TimedAnswer};
use crate::fault::{Direction, Fault, FaultLink, WireBandwidth, WireSnapshot};

const NEEDS: Needs = Needs {
    api: true,
    explorer: true,
    by_name: true,
    ..Needs::NONE
};
const LEG_SECONDS: f64 = 4.0;
const LEGS: usize = 8;
const IDLE_TIME: Duration = Duration::from_secs(5);
const READY: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(100);
const VELOCITY_SPAN: f64 = 0.05;
const WINDOW: f64 = 0.1;
const MAX_FRAME_GAP: f64 = 0.025;
const REACH: f64 = (VELOCITY_SPAN + WINDOW) / 2.0;
const START_TRIM: f64 = 0.6;
const END_TRIM: f64 = 0.35;
const MAX_LAG_MS: u32 = 1000;
/// How much of a leg's movement, and of its time in fresh states, the observer may miss.
const MAX_LEG_SHORTFALL: f64 = 0.25;

pub static CLEAN: Scenario = Scenario {
    name: "explorer-replication-clean",
    tags: &["explorer", "probe", "pulse"],
    guards: &["dcl-one #5117"],
    summary: "Measure rendered movement jitter and client-facing Pulse bandwidth with two explorers on a clean link.",
    needs: NEEDS,
    hostile: false,
    default_repeat: 1,
    run: |ctx| Box::pin(run(ctx, Profile::new(0, 0))),
};

pub static JITTER_100_MS: Scenario = Scenario {
    name: "explorer-replication-100ms-jitter",
    tags: &["explorer", "probe", "pulse", "faults"],
    guards: &["dcl-one #5117"],
    summary: "Measure rendered movement jitter and Pulse bandwidth with sender uplink delay 100 +/- 20 ms.",
    needs: NEEDS,
    hostile: false,
    default_repeat: 1,
    run: |ctx| Box::pin(run(ctx, Profile::new(100, 20))),
};

pub static JITTER_150_MS: Scenario = Scenario {
    name: "explorer-replication-150ms-jitter",
    tags: &["explorer", "probe", "pulse", "faults"],
    guards: &["dcl-one #5117"],
    summary: "Measure rendered movement jitter and Pulse bandwidth with sender uplink delay 150 +/- 30 ms.",
    needs: NEEDS,
    hostile: false,
    default_repeat: 1,
    run: |ctx| Box::pin(run(ctx, Profile::new(150, 30))),
};

pub fn all() -> Vec<&'static Scenario> {
    vec![&CLEAN, &JITTER_100_MS, &JITTER_150_MS]
}

#[derive(Debug, Clone, Copy, Serialize)]
struct Profile {
    uplink_delay_ms: u64,
    uplink_jitter_ms: u64,
}

impl Profile {
    const fn new(uplink_delay_ms: u64, uplink_jitter_ms: u64) -> Self {
        Self {
            uplink_delay_ms,
            uplink_jitter_ms,
        }
    }

    fn fault(self) -> Fault {
        if self.uplink_delay_ms == 0 {
            Fault::Pass
        } else {
            // Link adds a uniform delay between zero and jitter, and releases in arrival order.
            Fault::Link {
                delay: Duration::from_millis(self.uplink_delay_ms - self.uplink_jitter_ms),
                jitter: Duration::from_millis(2 * self.uplink_jitter_ms),
                loss: 0.0,
            }
        }
    }
}

fn vector(value: &Value) -> Option<[f64; 3]> {
    let array = value.as_array()?;
    Some([
        array.first()?.as_f64()?,
        array.get(1)?.as_f64()?,
        array.get(2)?.as_f64()?,
    ])
    .filter(|p| p.iter().all(|v| v.is_finite()))
}

async fn ready(ctx: &Ctx, explorer: &Explorer) -> Result<Value> {
    expect_async(
        ctx,
        "the explorer is in world and authenticated with Pulse",
        READY,
        POLL,
        || async {
            let world = explorer.poll("/world_state").await?;
            pulse_alive(explorer).await?;
            if world["inWorld"] == true
                && world["address"].is_string()
                && world["realmName"].is_string()
                && vector(&world["position"]).is_some()
            {
                Ok(world)
            } else {
                Err(format!("world={}", world["inWorld"]))
            }
        },
    )
    .await
}

async fn run(ctx: Ctx, profile: Profile) -> Result<()> {
    ensure!(
        ctx.transport() == Transport::Enet,
        "this benchmark uses native Explorer ENet; select --transport enet"
    );
    let fronts = Fronts::start(&ctx).await?;
    let observer_pulse = FaultLink::udp(
        &ctx,
        "replication observer pulse",
        SocketAddr::new(fronts.pulse.address().ip(), 0),
        ctx.stack().pulse_enet,
    )
    .await?;
    fronts.pulse.set(Direction::Uplink, profile.fault());

    let options = |index| ExplorerOptions {
        wallet_seed: wallet_seed_for(&ctx, "replication", index),
        extra: vec![
            "--preview".to_owned(),
            "--tick-hz".to_owned(),
            "60".to_owned(),
        ],
        ..ExplorerOptions::default()
    };
    // Once the first console has opened, the next actor cannot choose its port accidentally.
    let sender = Explorer::start_measurement(
        &ctx,
        "sender",
        options(0),
        fronts.api.address(),
        fronts.pulse.address(),
    )
    .await?;
    let observer = match Explorer::start_measurement(
        &ctx,
        "observer",
        options(1),
        fronts.api.address(),
        observer_pulse.address(),
    )
    .await
    {
        Ok(observer) => observer,
        Err(error) => {
            sender.stop().await;
            return Err(error);
        }
    };
    let result = measure(
        &ctx,
        profile,
        &sender,
        &observer,
        &fronts.pulse,
        &observer_pulse,
    )
    .await;
    tokio::join!(sender.stop(), observer.stop());
    result
}

#[derive(Clone, Copy, Serialize)]
struct Phase {
    sender: WireBandwidth,
    observer: WireBandwidth,
    total_kbit_s: f64,
}

struct WirePair {
    sender: WireSnapshot,
    observer: WireSnapshot,
}

impl WirePair {
    fn read(sender: &FaultLink, observer: &FaultLink) -> Result<Self> {
        Ok(Self {
            sender: sender.wire_snapshot()?,
            observer: observer.wire_snapshot()?,
        })
    }

    fn bandwidth_since(self, start: Self) -> Result<Phase> {
        let sender = self.sender.bandwidth_since(start.sender)?;
        let observer = self.observer.bandwidth_since(start.observer)?;
        let total_kbit_s = sender.uplink.kbit_s
            + sender.downlink.kbit_s
            + observer.uplink.kbit_s
            + observer.downlink.kbit_s;
        Ok(Phase {
            sender,
            observer,
            total_kbit_s,
        })
    }
}

// An extra flow can add handshake traffic or leave packets from a previous session in flight.
fn validate_flows(flows: [u64; 2]) -> Result<()> {
    for (name, flows) in ["sender", "observer"].into_iter().zip(flows) {
        ensure!(
            flows == 1,
            "{name} Pulse front saw {flows} client flows, expected exactly one"
        );
    }
    Ok(())
}

fn validate_traffic(flows: [u64; 2], moving: &Phase) -> Result<()> {
    validate_flows(flows)?;
    for (name, traffic) in [("sender", moving.sender), ("observer", moving.observer)] {
        for (direction, packets) in [
            ("uplink", traffic.uplink.packets),
            ("downlink", traffic.downlink.packets),
        ] {
            ensure!(
                packets > 0,
                "{name} Pulse front recorded no {direction} packets during movement"
            );
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Serialize)]
struct Leg {
    start_s: f64,
    end_s: f64,
}

#[derive(Clone, Copy, Debug, Serialize)]
struct Sample {
    at_s: f64,
    /// World coordinates, metres. The foreign transform's Bevy Z is converted to world Z.
    position: [f64; 3],
    server_time_s: Option<f64>,
    receipt_age_s: Option<f64>,
}

#[derive(Debug, Serialize)]
struct Percentiles {
    p50: f64,
    p95: f64,
    p99: f64,
}

impl Percentiles {
    fn of(mut samples: Vec<f64>) -> Self {
        samples.sort_by(f64::total_cmp);
        let rank = |percent: usize| samples[(samples.len() * percent).div_ceil(100) - 1];
        Self {
            p50: rank(50),
            p95: rank(95),
            p99: rank(99),
        }
    }
}

#[derive(Debug, Serialize)]
struct Movement {
    velocity_change_m_s: Percentiles,
    observed_velocity_change_m_s: Percentiles,
    sender_velocity_change_m_s: Percentiles,
    sender_speed_m_s: Percentiles,
    position_error_cm: Percentiles,
    lag_ms: u32,
    samples: usize,
    sender_samples: usize,
    observer_samples: usize,
    sender_sample_hz: f64,
    observer_sample_hz: f64,
}

async fn measure(
    ctx: &Ctx,
    profile: Profile,
    sender: &Explorer,
    observer: &Explorer,
    sender_pulse: &FaultLink,
    observer_pulse: &FaultLink,
) -> Result<()> {
    let (sender_world, observer_world) =
        tokio::try_join!(ready(ctx, sender), ready(ctx, observer))?;
    ensure!(
        sender_world["realmName"] == observer_world["realmName"],
        "explorers are in different realms"
    );
    source_reply(0.0, &sender_world)?;
    let wallet = sender_world["address"]
        .as_str()
        .context("sender has no wallet")?;
    ensure!(
        sender_world["address"] != observer_world["address"],
        "the explorers have the same wallet"
    );
    let [x, y, z] = vector(&sender_world["position"]).context("sender has no world position")?;
    let ends = [[x - 12.0, y, z], [x + 12.0, y, z]];
    let beside = [x, y, z + 4.0];
    tokio::try_join!(
        move_over(sender, ends[0], None),
        move_over(observer, beside, None)
    )?;
    let selected = observer
        .command(
            &format!("/movement_profile {wallet}"),
            Duration::from_secs(10),
        )
        .await?;
    ensure!(selected.ok, "could not select sender: {}", selected.output);
    expect_async(
        ctx,
        "the observer stands beside the path and sees the sender at its start",
        READY,
        POLL,
        || async {
            let world = observer.poll("/world_state").await?;
            let stands = vector(&world["position"]).ok_or("observer has no world position")?;
            if horizontal_distance(stands, beside) >= 1.0 {
                return Err(format!("observer stands at {stands:?}"));
            }
            let report = observer.poll("/foreign_movement").await?;
            let seen = observer_reply(0.0, &report, wallet).map_err(|e| e.to_string())?;
            if horizontal_distance(seen.position, ends[0]) < 1.0 {
                Ok(())
            } else {
                Err(format!("observer sees {:?}", seen.position))
            }
        },
    )
    .await?;

    validate_flows([
        sender_pulse.counters().flows,
        observer_pulse.counters().flows,
    ])?;
    let idle_start = WirePair::read(sender_pulse, observer_pulse)?;
    holds_for_async(
        ctx,
        "both Pulse sessions stay authenticated while idle",
        IDLE_TIME,
        POLL,
        || async { tokio::try_join!(pulse_alive(sender), pulse_alive(observer)).map(|_| ()) },
    )
    .await?;
    let idle = WirePair::read(sender_pulse, observer_pulse)?.bandwidth_since(idle_start)?;

    let origin = Instant::now();
    let (finished, watch) = watch::channel(false);
    let walk = async {
        // Record a little pre-roll and post-roll so the lag fit never has to extrapolate a trace.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let start = WirePair::read(sender_pulse, observer_pulse)?;
        let mut legs = Vec::with_capacity(LEGS);
        for index in 0..LEGS {
            let start_s = origin.elapsed().as_secs_f64();
            move_over(sender, ends[(index + 1) % 2], Some(LEG_SECONDS)).await?;
            legs.push(Leg {
                start_s,
                end_s: origin.elapsed().as_secs_f64(),
            });
        }
        let moving = WirePair::read(sender_pulse, observer_pulse)?.bandwidth_since(start)?;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let _ = finished.send(true);
        Ok::<_, anyhow::Error>((legs, moving))
    };
    let ((legs, moving), source_answers, observed_answers) = tokio::try_join!(
        walk,
        sender.trace("/world_state", origin, watch.clone()),
        observer.trace("/foreign_movement", origin, watch),
    )?;
    let flows = [
        sender_pulse.counters().flows,
        observer_pulse.counters().flows,
    ];
    // Preserve the captured replies before validating connection state or parsing positions.
    // In particular, a rejected sample or a changed console response remains diagnosable.
    let console_trace = ctx.work_dir().join("replication-console.json");
    let replies = |answers: &[TimedAnswer]| {
        answers
            .iter()
            .map(|timed| {
                json!({
                    "at_s": timed.at.as_secs_f64(),
                    "ok": timed.answer.ok,
                    "output": crate::engine::timeline::redact_text(&timed.answer.output),
                })
            })
            .collect::<Vec<_>>()
    };
    std::fs::write(
        &console_trace,
        serde_json::to_vec(&json!({
            "profile": profile, "legs": legs, "sender": replies(&source_answers),
            "observer": replies(&observed_answers),
            "wire": { "idle": idle, "moving": moving },
            "pulse_flows": { "sender": flows[0], "observer": flows[1] },
            "pulse_fronts": { "sender": sender_pulse.address(), "observer": observer_pulse.address() },
            "common_clock": "seconds since measurement pre-roll; console acceptance times",
        }))?,
    )?;
    validate_traffic(flows, &moving)?;
    pulse_alive(sender)
        .await
        .map_err(|reason| anyhow!(reason))?;
    pulse_alive(observer)
        .await
        .map_err(|reason| anyhow!(reason))?;
    observer_reply(
        origin.elapsed().as_secs_f64(),
        &observer.query("/foreign_movement").await?,
        wallet,
    )?;
    let stands = vector(&observer.query("/world_state").await?["position"])
        .context("observer has no world position")?;
    let source = on_run_clock(&read_answers("sender", source_answers, source_reply)?)?;
    let observed = on_run_clock(&read_answers(
        "observer",
        observed_answers,
        |at, report| observer_reply(at, report, wallet),
    )?)?;

    let trace = ctx.work_dir().join("replication-trace.json");
    std::fs::write(
        &trace,
        serde_json::to_vec_pretty(&json!({
            "profile": profile, "legs": legs, "sender": source, "observer": observed,
            "observer_stands": stands,
            "common_clock": "seconds since measurement pre-roll; each client's samples at the frames their positions belong to",
        }))?,
    )?;
    validate_proximity(&source, stands)?;
    let movement = movement_metrics(&source, &observed, &legs)?;
    ctx.note(
        "replication",
        json!({
            "profile": profile,
            "movement": movement,
            "wire": { "idle": idle, "moving": moving },
            "pulse_flows": { "sender": flows[0], "observer": flows[1] },
            "pulse_fronts": { "sender": sender_pulse.address(), "observer": observer_pulse.address() },
            "trace": trace.display().to_string(),
            "console_trace": console_trace.display().to_string(),
            "delay_model": "seeded uniform sender uplink, non-reordering; no loss, clean downlink",
        }),
    );
    Ok(())
}

/// One console answer that places the sender.
#[derive(Clone, Copy, Debug)]
struct Reply {
    /// When the console accepted the command, on the run's clock.
    accepted_s: f64,
    /// When the frame `position` belongs to started, on the engine's clock.
    frame_s: f64,
    /// World coordinates, metres.
    position: [f64; 3],
    server_time_s: Option<f64>,
    receipt_age_s: Option<f64>,
}

fn read_answers(
    client: &str,
    answers: Vec<TimedAnswer>,
    read: impl Fn(f64, &Value) -> Result<Reply>,
) -> Result<Vec<Reply>> {
    answers
        .into_iter()
        .map(|timed| {
            ensure!(
                timed.answer.ok,
                "{client} query failed: {}",
                timed.answer.output
            );
            let report = timed
                .answer
                .json()
                .with_context(|| format!("{client} query did not return JSON"))?;
            read(timed.at.as_secs_f64(), &report)
        })
        .collect()
}

/// Where the sender's last whole frame left it, from its `/world_state`. Its `position` is no use
/// here: the command can run before or after the player moves in its frame.
fn source_reply(accepted_s: f64, world: &Value) -> Result<Reply> {
    let frame = world
        .get("lastFrame")
        .context("the sender's explorer does not report `lastFrame`; use a newer build")?;
    Ok(Reply {
        accepted_s,
        frame_s: frame["secs"].as_f64().context("sender has no frame time")?,
        position: vector(&frame["position"]).context("sender has no world position")?,
        server_time_s: None,
        receipt_age_s: None,
    })
}

/// The sender's avatar as the observer draws it, from the observer's `/foreign_movement`.
fn observer_reply(accepted_s: f64, report: &Value, wallet: &str) -> Result<Reply> {
    ensure!(
        report["count"] == 1,
        "observer reports {} foreign players, expected one in the private test realm",
        report["count"]
    );
    ensure!(
        report["wallet"].as_str() == Some(wallet),
        "observer is not reporting the selected sender"
    );
    ensure!(
        report["timeline"]["lead_ms"].is_f64(),
        "observer is not playing the sender's states"
    );
    // A build without the field never gains it: `fatal` ends the wait for readiness at once.
    let frame_s = report["timeline"]
        .get("drawn_secs")
        .context(
            "fatal: the observer's explorer does not report `timeline.drawn_secs`; use a newer build",
        )?
        .as_f64()
        .context("the observer has not drawn the sender yet")?;
    let [x, y, z] = vector(&report["position"]).context("observer has no rendered transform")?;
    let server_time_s = report["timestamp"]
        .as_f64()
        .context("observer has no Pulse timestamp")?;
    let receipt_age_s = report["age"]
        .as_f64()
        .context("observer has no sample age")?;
    Ok(Reply {
        accepted_s,
        frame_s,
        position: [x, y, -z],
        server_time_s: Some(server_time_s),
        receipt_age_s: Some(receipt_age_s),
    })
}

/// Puts each of a client's replies at the frame its position belongs to. A command can wait a frame
/// for its answer, so its acceptance time would show as speed the avatar never had. The engine's
/// clock is moved onto the run's by one constant, the median distance between the two, which the
/// fitted lag takes up. Replies from one frame count once. The engine puts back a command it could
/// not run in its frame, behind later ones, so replies are ordered by their frames too.
fn on_run_clock(replies: &[Reply]) -> Result<Vec<Sample>> {
    let mut offsets: Vec<f64> = replies
        .iter()
        .map(|reply| reply.accepted_s - reply.frame_s)
        .collect();
    offsets.sort_by(f64::total_cmp);
    let offset = *offsets.get(offsets.len() / 2).context("no samples")?;
    let mut frames = replies.to_vec();
    frames.sort_by(|a, b| a.frame_s.total_cmp(&b.frame_s));
    frames.dedup_by_key(|reply| reply.frame_s);
    Ok(frames
        .into_iter()
        .map(|reply| Sample {
            at_s: reply.frame_s + offset,
            position: reply.position,
            server_time_s: reply.server_time_s,
            receipt_age_s: reply.receipt_age_s,
        })
        .collect())
}

/// Pulse picks how much of the sender it sends, and how often, by the players' horizontal
/// distance. The whole path has to lie in the nearest tier. Both positions are each client's own.
fn validate_proximity(source: &[Sample], observer: [f64; 3]) -> Result<()> {
    let near = f64::from(DEFAULT_AOI_TIER0_RADIUS);
    let farthest = source
        .iter()
        .map(|sample| horizontal_distance(sample.position, observer))
        .fold(0.0, f64::max);
    ensure!(
        farthest <= near,
        "the sender was up to {farthest:.1} m from the observer, outside Pulse's nearest tier ({near} m)"
    );
    Ok(())
}

fn horizontal_distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    (a[0] - b[0]).hypot(a[2] - b[2])
}

fn sample_hz(samples: &[Sample]) -> Result<f64> {
    ensure!(samples.len() > 1, "insufficient movement samples");
    ensure!(
        samples.windows(2).all(|pair| pair[0].at_s < pair[1].at_s),
        "non-increasing sample times"
    );
    let duration = samples.last().expect("at least two").at_s - samples[0].at_s;
    Ok(usize_f64(samples.len() - 1) / duration)
}

fn interpolate(samples: &[Sample], at: f64) -> Option<[f64; 3]> {
    let index = samples.partition_point(|sample| sample.at_s <= at);
    let before = samples.get(index.checked_sub(1)?)?;
    if before.at_s == at {
        return Some(before.position);
    }
    let after = samples.get(index)?;
    let ratio = (at - before.at_s) / (after.at_s - before.at_s);
    Some(std::array::from_fn(|axis| {
        before.position[axis] + ratio * (after.position[axis] - before.position[axis])
    }))
}

fn steady(legs: &[Leg], at: f64) -> bool {
    legs.iter()
        .any(|leg| leg.start_s + START_TRIM <= at && at <= leg.end_s - END_TRIM)
}

fn acceptable_gap(samples: &[Sample], at: f64) -> bool {
    let first = samples
        .partition_point(|sample| sample.at_s <= at - REACH)
        .saturating_sub(1);
    let last = samples
        .partition_point(|sample| sample.at_s <= at + REACH)
        .min(samples.len().saturating_sub(1));
    first < last
        && samples[first..=last]
            .windows(2)
            .all(|pair| pair[1].at_s - pair[0].at_s <= MAX_FRAME_GAP)
}

fn velocity(samples: &[Sample], at: f64) -> Option<[f64; 2]> {
    let a = interpolate(samples, at - VELOCITY_SPAN / 2.0)?;
    let b = interpolate(samples, at + VELOCITY_SPAN / 2.0)?;
    Some([(b[0] - a[0]) / VELOCITY_SPAN, (b[2] - a[2]) / VELOCITY_SPAN])
}

fn velocity_change(samples: &[Sample], at: f64) -> Option<[f64; 2]> {
    let before = velocity(samples, at - WINDOW / 2.0)?;
    let after = velocity(samples, at + WINDOW / 2.0)?;
    Some([after[0] - before[0], after[1] - before[1]])
}

fn lag_fit(source: &[Sample], observed: &[Sample], legs: &[Leg]) -> Result<u32> {
    // One constant path shift per run, minimizing the median horizontal displacement.
    // Scan in 2 ms increments; report a boundary hit rather than silently clipping a long lag.
    let mut best = None;
    for lag_ms in (0..=MAX_LAG_MS).step_by(2) {
        let lag = f64::from(lag_ms) / 1000.0;
        let mut distances = observed
            .iter()
            .filter_map(|sample| {
                let source_time = sample.at_s - lag;
                if !steady(legs, source_time) {
                    return None;
                }
                Some(horizontal_distance(
                    sample.position,
                    interpolate(source, source_time)?,
                ))
            })
            .collect::<Vec<_>>();
        if distances.is_empty() {
            continue;
        }
        distances.sort_by(f64::total_cmp);
        let median = distances[(distances.len() - 1) / 2];
        if best.is_none_or(|(_, previous)| median < previous) {
            best = Some((lag_ms, median));
        }
    }
    let (lag_ms, _) = best.context("no overlap between source and observer's steady movement")?;
    ensure!(
        lag_ms < MAX_LAG_MS,
        "fitted lag reaches the {MAX_LAG_MS} ms search boundary"
    );
    Ok(lag_ms)
}

/// Checks on each leg that the observer got fresh states and drew the sender's movement. The
/// velocity changes cannot tell: an avatar that stands still has none.
fn validate_legs(source: &[Sample], observed: &[Sample], legs: &[Leg], lag: f64) -> Result<()> {
    for (index, leg) in legs.iter().enumerate() {
        let number = index + 1;
        let (from, to) = (leg.start_s + START_TRIM, leg.end_s - END_TRIM);
        let newest_state = |at: f64| {
            let index = observed.partition_point(|sample| sample.at_s <= at);
            observed.get(index.checked_sub(1)?)?.server_time_s
        };
        let displacement = |samples: &[Sample], from: f64, to: f64| {
            let (a, b) = (interpolate(samples, from)?, interpolate(samples, to)?);
            Some([b[0] - a[0], b[2] - a[2]])
        };
        let (Some(first), Some(last), Some(sent), Some(seen)) = (
            newest_state(from + lag),
            newest_state(to + lag),
            displacement(source, from, to),
            displacement(observed, from + lag, to + lag),
        ) else {
            anyhow::bail!("leg {number}: the samples do not cover it");
        };
        ensure!(
            last - first >= (to - from) * (1.0 - MAX_LEG_SHORTFALL),
            "leg {number}: the observer's newest state advanced {:.2} s in {:.2} s",
            last - first,
            to - from
        );
        let sent_m = sent[0].hypot(sent[1]);
        ensure!(
            (seen[0] - sent[0]).hypot(seen[1] - sent[1]) <= sent_m * MAX_LEG_SHORTFALL,
            "leg {number}: the observer's avatar moved {seen:.1?} m (x, z) while the sender moved {sent:.1?} m"
        );
    }
    Ok(())
}

fn movement_metrics(source: &[Sample], observed: &[Sample], legs: &[Leg]) -> Result<Movement> {
    let sender_sample_hz = sample_hz(source)?;
    let observer_sample_hz = sample_hz(observed)?;
    ensure!(
        sender_sample_hz >= 50.0 && observer_sample_hz >= 50.0,
        "sample rates too low for this metric: sender {sender_sample_hz:.1} Hz, observer {observer_sample_hz:.1} Hz"
    );
    let lag_ms = lag_fit(source, observed, legs)?;
    let lag = f64::from(lag_ms) / 1000.0;
    validate_legs(source, observed, legs, lag)?;
    let mut changes = Vec::new();
    let mut raw_changes = Vec::new();
    let mut source_changes = Vec::new();
    let mut speeds = Vec::new();
    let mut errors = Vec::new();
    for sample in observed {
        let t = sample.at_s;
        let source_t = t - lag;
        if !steady(legs, source_t)
            || !acceptable_gap(source, source_t)
            || !acceptable_gap(observed, t)
        {
            continue;
        }
        let (Some(observed_dv), Some(source_dv), Some(position), Some(speed)) = (
            velocity_change(observed, t),
            velocity_change(source, source_t),
            interpolate(source, source_t),
            velocity(source, source_t),
        ) else {
            continue;
        };
        changes.push((observed_dv[0] - source_dv[0]).hypot(observed_dv[1] - source_dv[1]));
        raw_changes.push(observed_dv[0].hypot(observed_dv[1]));
        source_changes.push(source_dv[0].hypot(source_dv[1]));
        speeds.push(speed[0].hypot(speed[1]));
        errors.push(horizontal_distance(sample.position, position) * 100.0);
    }
    // Missing/gapped frames are excluded, but a nearly empty trace must not pass as a benchmark.
    let expected_steady_seconds = legs
        .iter()
        .map(|leg| (leg.end_s - leg.start_s - START_TRIM - END_TRIM).max(0.0))
        .sum::<f64>();
    let minimum = expected_steady_seconds * 60.0 / 2.0;
    ensure!(
        changes.len() >= 10 && usize_f64(changes.len()) >= minimum,
        "only {} valid samples in {expected_steady_seconds:.1} s of steady movement",
        changes.len()
    );
    let sender_speed_m_s = Percentiles::of(speeds);
    ensure!(
        (5.4..=6.6).contains(&sender_speed_m_s.p50),
        "source did not move at 6 m/s: median speed {} m/s",
        sender_speed_m_s.p50
    );
    Ok(Movement {
        samples: changes.len(),
        sender_samples: source.len(),
        observer_samples: observed.len(),
        sender_sample_hz,
        observer_sample_hz,
        lag_ms,
        velocity_change_m_s: Percentiles::of(changes),
        observed_velocity_change_m_s: Percentiles::of(raw_changes),
        sender_velocity_change_m_s: Percentiles::of(source_changes),
        position_error_cm: Percentiles::of(errors),
        sender_speed_m_s,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "test support")]

    use super::*;

    fn position(t: f64) -> [f64; 3] {
        [6.0 * t, 0.0, 4.0]
    }

    /// A 60 Hz trace of `seconds` whose avatar is where `position` puts it `lag_s` earlier, with
    /// states that keep arriving.
    fn trace(seconds: u32, lag_s: f64, position: impl Fn(f64) -> [f64; 3]) -> Vec<Sample> {
        (0..=seconds * 60)
            .map(|i| {
                let at_s = f64::from(i) / 60.0;
                Sample {
                    at_s,
                    position: position(at_s - lag_s),
                    server_time_s: Some(at_s),
                    receipt_age_s: Some(0.0),
                }
            })
            .collect()
    }

    fn path(lag_s: f64) -> Vec<Sample> {
        trace(4, lag_s, position)
    }

    /// The benchmark's own movement: eight four-second legs between two points 24 m apart.
    fn shuttle(t: f64) -> [f64; 3] {
        let walked = (t - 0.5).clamp(0.0, 32.0);
        let leg = (walked / LEG_SECONDS).floor();
        let along = 24.0 * (walked / LEG_SECONDS - leg);
        let out = leg.rem_euclid(2.0) < 1.0;
        [if out { along - 12.0 } else { 12.0 - along }, 0.0, 0.0]
    }

    fn shuttle_legs() -> Vec<Leg> {
        (0..8)
            .map(|index| {
                let start_s = 0.5 + LEG_SECONDS * f64::from(index);
                Leg {
                    start_s,
                    end_s: start_s + LEG_SECONDS,
                }
            })
            .collect()
    }

    #[test]
    fn a_shuttle_seen_late_is_a_valid_measurement() {
        let metrics = movement_metrics(
            &trace(34, 0.0, shuttle),
            &trace(34, 0.3, shuttle),
            &shuttle_legs(),
        )
        .unwrap();
        assert_eq!(metrics.lag_ms, 300);
        assert!(metrics.velocity_change_m_s.p99 < 1e-8);
        assert!(metrics.position_error_cm.p99 < 1e-8);
    }

    /// Standing still changes no velocity, so the velocity changes alone would score it as smooth.
    #[test]
    fn a_frozen_avatar_invalidates_the_measurement() {
        let error = movement_metrics(
            &trace(34, 0.0, shuttle),
            &trace(34, 0.3, |_| shuttle(0.0)),
            &shuttle_legs(),
        )
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("leg 1: the observer's avatar moved"),
            "{error}"
        );
    }

    #[test]
    fn an_avatar_frozen_for_one_leg_invalidates_the_measurement() {
        let legs = shuttle_legs();
        let frozen = legs[4];
        let observed = trace(34, 0.3, |t| {
            shuttle(if t < frozen.start_s || t > frozen.end_s {
                t
            } else {
                frozen.start_s
            })
        });
        let error = movement_metrics(&trace(34, 0.0, shuttle), &observed, &legs)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("leg 5: the observer's avatar moved"),
            "{error}"
        );
    }

    #[test]
    fn states_that_stop_arriving_invalidate_the_measurement() {
        let mut observed = trace(34, 0.3, shuttle);
        for sample in &mut observed {
            sample.server_time_s = sample.server_time_s.map(|at| at.min(10.0));
        }
        let error = movement_metrics(&trace(34, 0.0, shuttle), &observed, &shuttle_legs())
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("leg 3: the observer's newest state"),
            "{error}"
        );
    }

    #[test]
    fn lag_alignment_removes_a_constant_shift_from_movement_error() {
        let metrics = movement_metrics(
            &path(0.0),
            &path(0.3),
            &[Leg {
                start_s: 0.0,
                end_s: 3.0,
            }],
        )
        .unwrap();
        assert_eq!(metrics.lag_ms, 300);
        assert!(metrics.velocity_change_m_s.p99 < 1e-8);
        assert!(metrics.position_error_cm.p99 < 1e-8);
        assert!((metrics.sender_speed_m_s.p50 - 6.0).abs() < 1e-8);
    }

    #[test]
    fn a_gap_excludes_windows_around_it() {
        let mut path = path(0.0);
        path.remove(60);
        assert!(!acceptable_gap(&path, 1.0));
        assert!(acceptable_gap(&path, 1.3));
    }

    #[test]
    fn nearest_rank_percentiles() {
        let p = Percentiles::of((1..=100).map(f64::from).collect());
        assert_eq!([p.p50, p.p95, p.p99], [50.0, 95.0, 99.0]);
    }

    #[test]
    fn moving_traffic_requires_one_flow_and_packets_each_way_per_client() {
        let rate = crate::fault::WireRate {
            packets: 1,
            udp_payload_bytes: 32,
            ip_bytes: 60,
            kbit_s: 0.48,
        };
        let traffic = WireBandwidth {
            duration_seconds: 1.0,
            uplink: rate,
            downlink: rate,
        };
        let mut phase = Phase {
            sender: traffic,
            observer: traffic,
            total_kbit_s: 1.92,
        };
        assert!(validate_traffic([1, 1], &phase).is_ok());
        assert!(
            validate_traffic([0, 1], &phase)
                .unwrap_err()
                .to_string()
                .contains("sender Pulse front saw 0")
        );
        assert!(
            validate_traffic([1, 2], &phase)
                .unwrap_err()
                .to_string()
                .contains("observer Pulse front saw 2")
        );
        phase.observer.downlink.packets = 0;
        assert!(
            validate_traffic([1, 1], &phase)
                .unwrap_err()
                .to_string()
                .contains("observer Pulse front recorded no downlink")
        );
    }

    /// What `/foreign_movement` answers for a remote player that is playing (`movement_report` in
    /// the explorer's `foreign_dynamics.rs`, whose test pins the fields read here).
    fn report() -> Value {
        json!({
            "count": 1,
            "selector": "a",
            "animation": { "room_clip": 0, "fallback": 1, "other": 0 },
            "entity": "1234v5",
            "wallet": "a",
            "name": "sender",
            "version": 0,
            "position": [1.0, 2.0, -3.0],
            "jump": false,
            "movement": "run",
            "stance": null,
            "teleport": false,
            "timestamp": 2.0,
            "age": 0.1,
            "interval": 0.1,
            "target": [1.5, 2.0, -3.0],
            "velocity": [6.0, 0.0, 0.0],
            "yaw": 90.0,
            "timeline": {
                "delay_target_ms": 150.0,
                "lead_ms": 80.0,
                "drawn_secs": 41.5,
                "rate": 1.0,
                "buffered": 8,
                "offset_m": 0.0,
                "extrapolating": false,
            },
            "unavailable": { "stance": "No long fall, slide or stun at the playhead" },
        })
    }

    #[test]
    fn foreign_position_is_converted_to_world_coordinates() {
        let seen = observer_reply(1.0, &report(), "a").unwrap();
        assert_eq!(seen.position, [1.0, 2.0, 3.0]);
    }

    #[test]
    fn a_sender_the_observer_does_not_play_is_rejected() {
        let mut report = report();
        report["timeline"]["lead_ms"] = Value::Null;
        let error = observer_reply(1.0, &report, "a").unwrap_err().to_string();
        assert!(error.contains("not playing"), "{error}");
    }

    #[test]
    fn a_build_without_the_drawn_time_ends_the_wait_for_readiness() {
        let mut report = report();
        report["timeline"]
            .as_object_mut()
            .unwrap()
            .remove("drawn_secs");
        let error = observer_reply(1.0, &report, "a").unwrap_err().to_string();
        assert!(error.starts_with("fatal: "), "{error}");
    }

    /// A frame can start to play the sender before it draws it: that is not an old build.
    #[test]
    fn a_sender_not_drawn_yet_does_not_end_the_wait_for_readiness() {
        let mut report = report();
        report["timeline"]["drawn_secs"] = Value::Null;
        let error = observer_reply(1.0, &report, "a").unwrap_err().to_string();
        assert!(error.contains("not drawn"), "{error}");
        assert!(!error.starts_with("fatal: "), "{error}");
    }

    #[test]
    fn the_senders_position_comes_with_the_frame_that_moved_it() {
        let world = json!({
            "inWorld": true,
            "position": [1.1, 2.0, 3.0],
            "lastFrame": { "secs": 41.5, "position": [1.0, 2.0, 3.0] },
        });
        let reply = source_reply(1.0, &world).unwrap();
        assert_eq!(reply.position, [1.0, 2.0, 3.0]);
        assert!((reply.frame_s - 41.5).abs() < 1e-9);

        let old = json!({ "inWorld": true, "position": [1.0, 2.0, 3.0] });
        let error = source_reply(1.0, &old).unwrap_err().to_string();
        assert!(error.contains("lastFrame"), "{error}");
        let placeless = json!({ "position": null, "lastFrame": null });
        assert!(source_reply(1.0, &placeless).is_err());
    }

    /// Commands accepted a few milliseconds off the frames that answer them add no jitter.
    #[test]
    fn observer_samples_take_the_time_of_the_frame_that_drew_them() {
        let source = trace(34, 0.0, shuttle);
        let drawn = trace(34, 0.3, shuttle);
        let observations: Vec<Reply> = drawn
            .iter()
            .enumerate()
            .map(|(index, sample)| Reply {
                accepted_s: sample.at_s + if index % 10 == 0 { 0.004 } else { 0.0 },
                frame_s: sample.at_s + 41.5,
                position: sample.position,
                server_time_s: Some(sample.at_s),
                receipt_age_s: Some(0.0),
            })
            .collect();

        let mut accepted = drawn;
        for (sample, seen) in accepted.iter_mut().zip(&observations) {
            sample.at_s = seen.accepted_s;
        }
        let noisy = movement_metrics(&source, &accepted, &shuttle_legs()).unwrap();
        assert!(noisy.velocity_change_m_s.p95 > 0.4);

        let observed = on_run_clock(&observations).unwrap();
        let metrics = movement_metrics(&source, &observed, &shuttle_legs()).unwrap();
        assert_eq!(metrics.lag_ms, 300);
        assert!(metrics.velocity_change_m_s.p99 < 1e-6);
    }

    #[test]
    fn replies_from_one_frame_count_once() {
        let seen = |accepted_s, frame_s| Reply {
            accepted_s,
            frame_s,
            position: [0.0; 3],
            server_time_s: Some(0.0),
            receipt_age_s: Some(0.0),
        };
        let samples =
            on_run_clock(&[seen(1.0, 41.0), seen(1.004, 41.0), seen(1.02, 41.02)]).unwrap();
        assert_eq!(samples.len(), 2);
        assert!((samples[1].at_s - samples[0].at_s - 0.02).abs() < 1e-9);
    }

    /// The engine can answer a command after one it accepted later.
    #[test]
    fn replies_are_placed_in_the_order_of_their_frames() {
        let source = trace(34, 0.0, shuttle);
        let mut observations: Vec<Reply> = trace(34, 0.3, shuttle)
            .iter()
            .map(|sample| Reply {
                accepted_s: sample.at_s,
                frame_s: sample.at_s + 41.5,
                position: sample.position,
                server_time_s: Some(sample.at_s),
                receipt_age_s: Some(0.0),
            })
            .collect();
        for index in (100..observations.len() - 1).step_by(200) {
            let accepted = (
                observations[index].accepted_s,
                observations[index + 1].accepted_s,
            );
            observations.swap(index, index + 1);
            (
                observations[index].accepted_s,
                observations[index + 1].accepted_s,
            ) = accepted;
        }

        let observed = on_run_clock(&observations).unwrap();
        assert_eq!(observed.len(), observations.len());
        let metrics = movement_metrics(&source, &observed, &shuttle_legs()).unwrap();
        assert!(metrics.velocity_change_m_s.p99 < 1e-6);
    }

    #[test]
    fn a_sender_outside_the_nearest_tier_invalidates_the_measurement() {
        let source = trace(34, 0.0, shuttle);
        assert!(validate_proximity(&source, [0.0, 0.0, 4.0]).is_ok());
        let error = validate_proximity(&source, [19.0, 0.0, 0.0])
            .unwrap_err()
            .to_string();
        assert!(error.contains("up to 31.0 m"), "{error}");
    }

    #[test]
    fn additional_foreign_players_invalidate_private_measurement() {
        let mut report = report();
        report["count"] = json!(2);
        assert!(
            observer_reply(1.0, &report, "a")
                .unwrap_err()
                .to_string()
                .contains("2 foreign players")
        );
    }
}
