//! A live native Explorer A/B measurement for networking changes. Both actors run the
//! production movement paths. The tool measures the client's actual Pulse datagrams and
//! lag-aligns the observed transform to the source transform.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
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

fn wallet_seed(ctx: &Ctx, index: u32) -> u64 {
    let digest = Sha256::digest(format!(
        "{}/{}/{index}",
        ctx.realm("replication"),
        ctx.seed()
    ));
    u64::from_be_bytes(digest[..8].try_into().expect("eight bytes")) | 1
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
            let pulse = explorer.poll("/pulse_state").await?;
            if world["inWorld"] == true
                && world["address"].is_string()
                && world["realmName"].is_string()
                && vector(&world["position"]).is_some()
                && pulse["state"] == "authenticated"
            {
                Ok(world)
            } else {
                Err(format!(
                    "world={} pulse={}",
                    world["inWorld"], pulse["state"]
                ))
            }
        },
    )
    .await
}

async fn pulse_alive(explorer: &Explorer) -> Result<(), String> {
    let state = explorer.poll("/pulse_state").await?;
    if state["state"] == "authenticated" {
        Ok(())
    } else {
        Err(format!(
            "{} reports Pulse as {}",
            explorer.name(),
            state["state"]
        ))
    }
}

async fn move_to(explorer: &Explorer, target: [f64; 3], duration: Option<f64>) -> Result<()> {
    let [x, y, z] = target;
    let duration = duration.map_or_else(String::new, |duration| format!(" {duration}"));
    let command = format!("/move_player_to {x} {y} {z}{duration}");
    let answer = explorer.command(&command, Duration::from_secs(15)).await?;
    ensure!(answer.ok, "{} failed: {}", explorer.name(), answer.output);
    Ok(())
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
        wallet_seed: wallet_seed(&ctx, index),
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

fn validate_traffic(flows: [u64; 2], moving: &Phase) -> Result<()> {
    for (name, flows, traffic) in [
        ("sender", flows[0], moving.sender),
        ("observer", flows[1], moving.observer),
    ] {
        // The links count every new UDP flow cumulatively, so this also detects an unexpected
        // client on a front or a reconnect which opens another flow during the capture.
        ensure!(
            flows == 1,
            "{name} Pulse front saw {flows} client flows, expected exactly one"
        );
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
        move_to(sender, ends[0], None),
        move_to(observer, beside, None)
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
        "observer sees the sender at the start of its path in the near tier",
        READY,
        POLL,
        || async {
            let report = observer.poll("/foreign_movement").await?;
            let sample = observed_sample(0.0, &report, wallet).map_err(|e| e.to_string())?;
            if horizontal_distance(sample.position, ends[0]) < 1.0 {
                Ok(())
            } else {
                Err(format!("observer sees {:?}", sample.position))
            }
        },
    )
    .await?;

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
            move_to(sender, ends[(index + 1) % 2], Some(LEG_SECONDS)).await?;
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
        sender.trace("/player_position", origin, watch.clone()),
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
    observed_sample(
        origin.elapsed().as_secs_f64(),
        &observer.query("/foreign_movement").await?,
        wallet,
    )?;
    let source: Vec<Sample> = source_answers
        .into_iter()
        .map(source_sample)
        .collect::<Result<_>>()?;
    let observed: Vec<Sample> = observed_answers
        .into_iter()
        .map(|timed| {
            ensure!(
                timed.answer.ok,
                "observer query failed: {}",
                timed.answer.output
            );
            let report = timed
                .answer
                .json()
                .context("observer query did not return JSON")?;
            observed_sample(timed.at.as_secs_f64(), &report, wallet)
        })
        .collect::<Result<_>>()?;

    let trace = ctx.work_dir().join("replication-trace.json");
    std::fs::write(
        &trace,
        serde_json::to_vec_pretty(&json!({
            "profile": profile, "legs": legs, "sender": source, "observer": observed,
            "common_clock": "seconds since measurement pre-roll; console acceptance times",
        }))?,
    )?;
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

fn source_sample(timed: TimedAnswer) -> Result<Sample> {
    ensure!(
        timed.answer.ok,
        "sender query failed: {}",
        timed.answer.output
    );
    let output = timed.answer.output.trim();
    let position: Vec<f64> = output
        .trim_start_matches('(')
        .trim_end_matches(')')
        .split(',')
        .map(|piece| piece.trim().parse::<f64>())
        .collect::<Result<_, _>>()?;
    let position: [f64; 3] = position
        .try_into()
        .map_err(|_| anyhow!("invalid sender position: {output}"))?;
    ensure!(
        position.iter().all(|p| p.is_finite()),
        "non-finite sender position"
    );
    Ok(Sample {
        at_s: timed.at.as_secs_f64(),
        position,
        server_time_s: None,
        receipt_age_s: None,
    })
}

fn observed_sample(at_s: f64, report: &Value, wallet: &str) -> Result<Sample> {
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
        report["timeline"]["far_tier"] == false,
        "sender is outside observer's near tier or has no playback"
    );
    let [x, y, z] = vector(&report["position"]).context("observer has no rendered transform")?;
    let server_time_s = report["timestamp"]
        .as_f64()
        .context("observer has no Pulse timestamp")?;
    let receipt_age_s = report["age"]
        .as_f64()
        .context("observer has no sample age")?;
    ensure!(
        server_time_s.is_finite() && receipt_age_s.is_finite(),
        "invalid observer timestamp"
    );
    Ok(Sample {
        at_s,
        position: [x, y, -z],
        server_time_s: Some(server_time_s),
        receipt_age_s: Some(receipt_age_s),
    })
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

fn movement_metrics(source: &[Sample], observed: &[Sample], legs: &[Leg]) -> Result<Movement> {
    let sender_sample_hz = sample_hz(source)?;
    let observer_sample_hz = sample_hz(observed)?;
    ensure!(
        sender_sample_hz >= 50.0 && observer_sample_hz >= 50.0,
        "sample rates too low for this metric: sender {sender_sample_hz:.1} Hz, observer {observer_sample_hz:.1} Hz"
    );
    let lag_ms = lag_fit(source, observed, legs)?;
    let lag = f64::from(lag_ms) / 1000.0;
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

    fn path(lag_s: f64) -> Vec<Sample> {
        (0..=240)
            .map(|i| {
                let at_s = f64::from(i) / 60.0;
                Sample {
                    at_s,
                    position: position(at_s - lag_s),
                    server_time_s: None,
                    receipt_age_s: None,
                }
            })
            .collect()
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

    #[test]
    fn foreign_position_is_converted_to_world_coordinates() {
        let sample = observed_sample(
            1.0,
            &json!({
            "count": 1, "wallet": "a", "position": [1.0, 2.0, -3.0], "timestamp": 2.0, "age": 0.1,
                "timeline": { "far_tier": false },
            }),
            "a",
        )
        .unwrap();
        assert_eq!(sample.position, [1.0, 2.0, 3.0]);
    }

    #[test]
    fn additional_foreign_players_invalidate_private_measurement() {
        let report = json!({
            "count": 2, "wallet": "a", "position": [1.0, 2.0, -3.0], "timestamp": 2.0,
            "age": 0.1, "timeline": { "far_tier": false },
        });
        assert!(
            observed_sample(1.0, &report, "a")
                .unwrap_err()
                .to_string()
                .contains("2 foreign players")
        );
    }
}
