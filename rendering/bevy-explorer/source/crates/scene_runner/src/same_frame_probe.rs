use bevy::prelude::*;
use common::{latency_probe, same_frame_key::WebKeyEdge};
use dcl_component::{
    proto_components::sdk::components::PbAvatarMovement, DclReader, SceneComponentId, SceneEntityId,
};
use dcl_types::interface::{CrdtStore, CrdtType};
use serde_json::json;

use crate::renderer_context::RendererSceneContext;

// SDK custom-component number for the two named diagnostic schemas. No public component changes.
const TICK: SceneComponentId = SceneComponentId(1780541349);
pub(crate) const CANDIDATE: SceneComponentId = SceneComponentId(253979806);
const EXACT_CONTROLLER: Option<&str> = option_env!("DCL_PRIVATE_SAME_FRAME_CONTROLLER");
const MAX_INTERVAL: f64 = 0.25;
const MAX_UNCERTAINTY: f64 = 0.002;
const CLOCK_EPSILON: f64 = 1e-6;
const SPEED_LIMIT: f64 = 8.001;

fn failed_checks<const N: usize>(checks: [bool; N]) -> u32 {
    checks
        .into_iter()
        .enumerate()
        .fold(0, |mask, (bit, passed)| mask | (u32::from(!passed) << bit))
}

pub(crate) fn matches_portable(cid: &str, portable: bool) -> bool {
    cfg!(target_arch = "wasm32") && portable && EXACT_CONTROLLER == Some(cid)
}

pub fn flat_track(cid: &str) -> bool {
    matches!(
        cid,
        "bafkreiaoplar5xb3guck4zogg76yjyj4vhwiw4w64xm47n3png7yt65any"
            | "bafkreie3srow2i5epqnixujdr2c46mvusa5247yxademiikubqulpcjgky"
            | "bafkreig2lrxm4gxgma5pqz5x4ftlw4s2vss5zlnwqjim2nmn3iwbp5txt4"
            | "bafkreibwyl4bjqkfqpwzvntg7fxkqd5vt5oqe3ob2ee6rdcawya4f57wia"
    )
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
pub(crate) struct RoutedPulseStart {
    pub edge: u32,
    #[serde(rename = "actionTimestamp")]
    pub action_timestamp: u32,
    #[serde(rename = "offsetLo")]
    pub offset_lo: f64,
    #[serde(rename = "offsetHi")]
    pub offset_hi: f64,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct RoutedEdge {
    pub root: Entity,
    pub generation: u32,
    pub frame: u32,
    pub edge: u32,
    pub action_timestamp: u32,
    pub down: bool,
    pub step: f64,
    pub offset_lo: f64,
    pub offset_hi: f64,
    pub pulse_start: Option<RoutedPulseStart>,
    pub deferred: bool,
}

struct PendingPulse {
    edge: RoutedEdge,
    confirmed_owner: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Sent {
    root: Entity,
    generation: u32,
    frame: u32,
    job: u32,
    initiated_at: f64,
    edge: Option<RoutedEdge>,
}

#[derive(Clone, Copy, Default)]
struct Ack {
    frame: u32,
    job: u32,
    edge: u32,
    applied: bool,
    requested_z: f32,
}

#[derive(Clone, Copy, Debug)]
struct Candidate {
    generation: u32,
    frame: u32,
    job: u32,
    edge: u32,
    action_timestamp: u32,
    mean_z: f64,
    stock_z: f64,
    pulse_start_edge: u32,
    pulse_start_action_timestamp: u32,
    deferred: u32,
}

impl Candidate {
    fn decode(raw: &[u8]) -> Option<Self> {
        if raw.len() != 48 {
            return None;
        }
        let u32_at = |offset| {
            Some(u32::from_le_bytes(
                raw.get(offset..offset + 4)?.try_into().ok()?,
            ))
        };
        let f64_at = |offset| {
            Some(f64::from_le_bytes(
                raw.get(offset..offset + 8)?.try_into().ok()?,
            ))
        };
        Some(Self {
            generation: u32_at(0)?,
            frame: u32_at(4)?,
            job: u32_at(8)?,
            edge: u32_at(12)?,
            action_timestamp: u32_at(16)?,
            mean_z: f64_at(20)?,
            stock_z: f64_at(28)?,
            pulse_start_edge: u32_at(36)?,
            pulse_start_action_timestamp: u32_at(40)?,
            deferred: u32_at(44)?,
        })
    }
}

#[derive(Clone, Copy, Debug)]
struct Accepted {
    sent: Sent,
    edge: RoutedEdge,
    candidate: Candidate,
    stock: Vec3,
    stock_timestamp: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct ApplyChoice {
    accepted: Accepted,
    pub requested: Vec3,
    split: bool,
    reason: &'static str,
}

#[derive(Resource, Default)]
pub struct PhaseProbe {
    split: Option<bool>,
    root: Option<Entity>,
    seq: u32,
    routed: Option<RoutedEdge>,
    pending_pulse: Option<PendingPulse>,
    last_dispatch: Option<u32>,
    in_flight: Option<Sent>,
    accepted: Option<Accepted>,
    ack: Ack,
    last_ack_sent: u32,
}

impl PhaseProbe {
    /// Once per owned diagnostic session, before feeding input.
    pub fn arm(&mut self, split: bool) -> bool {
        if !cfg!(target_arch = "wasm32") || EXACT_CONTROLLER.is_none() || self.split.is_some() {
            return false;
        }
        self.split = Some(split);
        true
    }

    pub fn mode(&self) -> &'static str {
        match self.split {
            None => "disabled",
            Some(false) => "control",
            Some(true) => "split",
        }
    }

    pub fn controller_cid() -> Option<&'static str> {
        EXACT_CONTROLLER
    }

    pub fn has_candidate(&self) -> bool {
        self.accepted.is_some()
    }

    pub(crate) fn route(&mut self, edge: RoutedEdge) {
        if self.split.is_some() {
            self.routed = Some(edge);
        }
    }

    pub(crate) fn route_late_pulse(&mut self, edge: RoutedEdge) {
        let failures = failed_checks([
            self.split.is_some(),
            self.root.is_none_or(|root| root == edge.root),
            edge.pulse_start.is_some(),
        ]);
        latency_probe::mark(
            "WebWLatePulseSeal",
            edge.frame,
            edge.edge,
            [failures as f32, 0.0, 0.0],
        );
        if failures == 0 {
            self.pending_pulse = Some(PendingPulse {
                edge,
                confirmed_owner: false,
            });
        }
    }

    pub fn needs_late_pulse_owner(&self, frame: u32) -> bool {
        self.pending_pulse
            .as_ref()
            .is_some_and(|pulse| pulse.edge.frame == frame)
    }

    pub fn confirm_late_pulse_owner(
        &mut self,
        frame: u32,
        root: Entity,
        generation: u32,
        reply_frame: u32,
        requested: Vec3,
        flat_scope_failures: u16,
    ) {
        if let Some(pulse) = self
            .pending_pulse
            .as_mut()
            .filter(|pulse| pulse.edge.frame == frame)
        {
            let failures = failed_checks([
                pulse.edge.root == root,
                pulse.edge.generation == generation,
                reply_frame == frame,
                flat_scope_failures == 0,
                requested.z.abs() <= 1e-5,
            ]);
            pulse.confirmed_owner = failures == 0;
            latency_probe::mark_detail(
                "WebWLatePulseOwner",
                frame,
                pulse.edge.edge,
                [failures as f32, flat_scope_failures as f32, requested.z],
                json!({"root": root.to_bits(), "expectedRoot": pulse.edge.root.to_bits(),
                    "generation": generation, "expectedGeneration": pulse.edge.generation, "replyFrame": reply_frame}),
            );
        }
    }

    pub(crate) fn promote_pulse(
        &mut self,
        frame: u32,
        step: f64,
        first: WebKeyEdge,
        last: WebKeyEdge,
    ) {
        let Some((pending, start)) = self.pending_pulse.take().and_then(|pending| {
            let start = pending.edge.pulse_start?;
            Some((pending, start))
        }) else {
            latency_probe::mark(
                "WebWFollowingPromote",
                frame,
                last.source_seq,
                [1.0, 0.0, 0.0],
            );
            return;
        };
        let mut edge = pending.edge;
        let failures = failed_checks([
            true, // bit 0 is absence of a sealed pulse
            pending.confirmed_owner,
            edge.frame.checked_add(1) == Some(frame),
            self.last_dispatch == Some(edge.frame),
            first.source_seq == start.edge,
            last.source_seq == edge.edge,
            first.held_after && !last.held_after,
            (first.offset_lo_secs, first.offset_hi_secs) == (start.offset_lo, start.offset_hi),
            (last.offset_lo_secs, last.offset_hi_secs) == (edge.offset_lo, edge.offset_hi),
        ]);
        latency_probe::mark(
            "WebWFollowingPromote",
            frame,
            last.source_seq,
            [failures as f32, 0.0, 0.0],
        );
        if failures != 0 {
            return;
        }
        edge.frame = frame;
        edge.step = step;
        edge.deferred = true;
        self.route(edge);
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare(
        &mut self,
        root: Entity,
        context: &mut RendererSceneContext,
        frame: u32,
        initiated_at: f64,
        step: f64,
        allowed: bool,
    ) -> Option<Sent> {
        let ready = failed_checks([
            self.split.is_some(),
            allowed,
            matches_portable(&context.hash, context.is_portable),
            self.root.is_none_or(|known| known == root),
            self.in_flight.is_none(),
        ]);
        if let Some(edge) = self.routed.filter(|edge| edge.deferred) {
            latency_probe::mark(
                "WebWFollowingDispatch",
                frame,
                edge.edge,
                [ready as f32, 0.0, 0.0],
            );
        }
        if ready != 0 {
            return None;
        }
        if let Some(old) = self.accepted.take() {
            self.record_fallback(old.sent, old.edge, frame, "no-apply");
        }
        self.root = Some(root);
        self.seq = self
            .seq
            .checked_add(1)
            .filter(|seq| *seq <= i32::MAX as u32)?;
        let edge = self.routed.take().filter(|edge| {
            let failures = failed_checks([
                edge.root == root,
                edge.generation == context.start_tick,
                edge.frame == frame,
                edge.edge > 0
                    && edge.edge <= i32::MAX as u32
                    && edge.action_timestamp <= i32::MAX as u32,
                self.last_dispatch.and_then(|last| last.checked_add(1)) == Some(frame),
                step.is_finite() && step > 0.0 && step <= MAX_INTERVAL,
                edge.step.is_finite() && (edge.step - step).abs() <= CLOCK_EPSILON,
                edge.offset_lo.is_finite()
                    && edge.offset_hi.is_finite()
                    && edge.offset_lo >= 0.0
                    && edge.offset_lo <= edge.offset_hi
                    && edge.offset_hi <= step
                    && edge.offset_hi - edge.offset_lo <= MAX_UNCERTAINTY,
                edge.pulse_start.is_none_or(|start| {
                    !edge.down
                        && start.edge > 0
                        && start.edge < edge.edge
                        && start.action_timestamp < edge.action_timestamp
                        && start.offset_lo.is_finite()
                        && start.offset_hi.is_finite()
                        && start.offset_lo >= 0.0
                        && start.offset_lo <= start.offset_hi
                        && start.offset_hi < edge.offset_lo
                        && start.offset_hi - start.offset_lo <= MAX_UNCERTAINTY
                }),
            ]);
            if edge.deferred {
                latency_probe::mark(
                    "WebWFollowingWitness",
                    frame,
                    edge.edge,
                    [failures as f32, 0.0, 0.0],
                );
            }
            failures == 0
        });
        let sent = Sent {
            root,
            generation: context.start_tick,
            frame,
            job: self.seq,
            initiated_at,
            edge,
        };
        let mut bytes = Vec::with_capacity(100);
        for value in [
            sent.generation,
            frame,
            sent.job,
            edge.map_or(0, |value| value.edge),
            edge.map_or(0, |value| value.action_timestamp),
            u32::from(edge.is_some_and(|value| value.down)),
        ] {
            bytes.extend(value.to_le_bytes());
        }
        for value in [
            edge.map_or(0.0, |value| value.offset_lo),
            edge.map_or(0.0, |value| value.offset_hi),
            step,
        ] {
            bytes.extend(value.to_le_bytes());
        }
        for value in [
            self.ack.frame,
            self.ack.job,
            self.ack.edge,
            u32::from(self.ack.applied),
        ] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(f64::from(self.ack.requested_z).to_le_bytes());
        let pulse = edge.and_then(|edge| edge.pulse_start);
        bytes.extend(pulse.map_or(0, |start| start.edge).to_le_bytes());
        bytes.extend(
            pulse
                .map_or(0, |start| start.action_timestamp)
                .to_le_bytes(),
        );
        bytes.extend(pulse.map_or(0.0, |start| start.offset_lo).to_le_bytes());
        bytes.extend(pulse.map_or(0.0, |start| start.offset_hi).to_le_bytes());
        bytes.extend(u32::from(edge.is_some_and(|edge| edge.deferred)).to_le_bytes());
        context.crdt_store.force_update(
            TICK,
            CrdtType::LWW_ROOT,
            SceneEntityId::ROOT,
            Some(&mut DclReader::new(&bytes)),
        );
        Some(sent)
    }

    pub(crate) fn dispatched(&mut self, sent: Sent) {
        self.last_dispatch = Some(sent.frame);
        self.in_flight = Some(sent);
        if let Some(edge) = sent.edge {
            latency_probe::mark_detail(
                "PhaseWitness",
                sent.frame,
                sent.job,
                [0.0; 3],
                json!({
                    "edge": edge.edge, "actionTimestamp": edge.action_timestamp, "down": edge.down,
                    "generation": sent.generation, "offsetSeconds": [edge.offset_lo, edge.offset_hi],
                    "stepSeconds": edge.step, "mode": self.mode(), "pulseStart": edge.pulse_start,
                    "deferred": edge.deferred, "sourceFrame": sent.frame - u32::from(edge.deferred),
                }),
            );
        }
        if self.ack.job > 0 && self.ack.job != self.last_ack_sent {
            self.last_ack_sent = self.ack.job;
            latency_probe::mark_detail(
                "PhaseAckSent",
                sent.frame,
                self.ack.job,
                [0.0; 3],
                json!({
                    "edge": self.ack.edge, "targetFrame": self.ack.frame, "splitApplied": self.ack.applied,
                    "requestedZ": self.ack.requested_z,
                }),
            );
        }
    }

    pub(crate) fn received(&mut self, root: Entity, generation: u32, frame: u32, crdt: &CrdtStore) {
        if !self.in_flight.is_some_and(|sent| sent.root == root) {
            return;
        }
        let Some(sent) = self.in_flight.take() else {
            return;
        };
        let Some(edge) = sent.edge else {
            return;
        };
        if frame != sent.frame || generation != sent.generation {
            self.record_fallback(sent, edge, frame, "late-reply-or-generation");
            return;
        }
        let candidate = crdt
            .get(CANDIDATE, CrdtType::LWW_ROOT, SceneEntityId::ROOT)
            .and_then(Candidate::decode);
        let stock_entry = crdt
            .lww
            .get(&SceneComponentId::AVATAR_MOVEMENT)
            .and_then(|state| state.last_write.get(&SceneEntityId::PLAYER))
            .filter(|entry| entry.is_some);
        let Some((candidate, stock_entry)) = candidate.zip(stock_entry) else {
            self.record_fallback(sent, edge, frame, "no-candidate-or-stock-update");
            return;
        };
        let stock = DclReader::new(&stock_entry.data)
            .read::<PbAvatarMovement>()
            .ok()
            .and_then(|movement| movement.velocity)
            .map(|value| value.world_vec_to_vec3());
        let Some(stock) =
            stock.filter(|stock| stock.is_finite() && f64::from(-stock.z) == candidate.stock_z)
        else {
            self.record_fallback(sent, edge, frame, "stock-reply-mismatch");
            return;
        };
        if candidate.generation != generation
            || candidate.frame != sent.frame
            || candidate.job != sent.job
            || candidate.edge != edge.edge
            || candidate.action_timestamp != edge.action_timestamp
            || candidate.pulse_start_edge != edge.pulse_start.map_or(0, |start| start.edge)
            || candidate.pulse_start_action_timestamp
                != edge.pulse_start.map_or(0, |start| start.action_timestamp)
            || candidate.deferred != u32::from(edge.deferred)
            || !candidate.mean_z.is_finite()
            || !(0.0..=SPEED_LIMIT).contains(&candidate.mean_z)
        {
            self.record_fallback(sent, edge, frame, "candidate-mismatch");
            return;
        }
        let stock_timestamp = stock_entry.timestamp.0;
        self.accepted = Some(Accepted {
            sent,
            edge,
            candidate,
            stock,
            stock_timestamp,
        });
        latency_probe::mark_detail(
            "PhaseCandidate",
            frame,
            sent.job,
            [stock.x, stock.y, -stock.z],
            json!({
                "edge": edge.edge, "generation": generation, "actionTimestamp": edge.action_timestamp,
                "stockTimestamp": stock_timestamp, "splitRequestedZ": candidate.mean_z,
            }),
        );
    }

    pub(crate) fn scene_log(&self, root: Entity, frame: u32, message: &str) {
        if self.root != Some(root) {
            return;
        }
        let (stage, payload) =
            if let Some(payload) = phase_payload(message, "LOCOMOTION_PHASE_REJECT ") {
                ("WebWFollowingSdkGuard", payload)
            } else if let Some(payload) = phase_ack_payload(message) {
                ("PhaseAckObserved", payload)
            } else {
                return;
            };
        let Some(job) = payload
            .get("job")
            .and_then(|job| job.as_u64())
            .and_then(|job| u32::try_from(job).ok())
        else {
            return;
        };
        latency_probe::mark_detail(stage, frame, job, [0.0; 3], payload);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn choose(
        &mut self,
        frame: u32,
        stock_root: Entity,
        stock_generation: u32,
        stock_reply_frame: u32,
        stock_initiated_at: f64,
        requested: Vec3,
        flat_scope_failures: u16,
    ) -> Option<ApplyChoice> {
        let accepted = self.accepted.take()?;
        let sent = accepted.sent;
        let reason = if frame != sent.frame
            || stock_reply_frame != frame
            || stock_root != sent.root
            || stock_generation != sent.generation
            || stock_initiated_at != sent.initiated_at
            || requested != accepted.stock
        {
            "stock-priority-winner-mismatch"
        } else if flat_scope_failures != 0 {
            "outside-flat-kcc-scope"
        } else if self.split == Some(true) {
            "split"
        } else {
            "control"
        };
        let split = reason == "split";
        let mut requested = requested;
        if split {
            requested.z = -(accepted.candidate.mean_z as f32);
        }
        latency_probe::mark_detail(
            "PhaseSelected",
            frame,
            sent.job,
            [requested.x, requested.y, -requested.z],
            json!({
                "edge": accepted.edge.edge, "generation": sent.generation, "targetFrame": sent.frame,
                "stockTimestamp": accepted.stock_timestamp, "reason": reason,
                "flatScopeFailures": flat_scope_failures,
            }),
        );
        Some(ApplyChoice {
            accepted,
            requested,
            split,
            reason,
        })
    }

    pub fn finish(
        &mut self,
        choice: ApplyChoice,
        frame: u32,
        before: Vec3,
        after: Vec3,
        seconds: f64,
    ) {
        let sent = choice.accepted.sent;
        let edge = choice.accepted.edge;
        let delta = after - before;
        let scope_ok = (f64::from(delta.z) - f64::from(choice.requested.z) * seconds).abs()
            <= 0.003
            && delta.x.abs() <= 0.003
            && delta.y.abs() <= 0.003;
        self.ack = Ack {
            frame: sent.frame,
            job: sent.job,
            edge: edge.edge,
            applied: choice.split,
            requested_z: -choice.requested.z,
        };
        latency_probe::mark_detail(
            "PhaseApplied",
            frame,
            sent.job,
            [after.x, after.y, -after.z],
            json!({
                "edge": edge.edge, "generation": sent.generation, "targetFrame": sent.frame,
                "stockTimestamp": choice.accepted.stock_timestamp, "reason": choice.reason,
                "splitApplied": choice.split, "scopeMatchesAppliedPose": scope_ok, "requestedZ": -choice.requested.z,
                "delta": [delta.x, delta.y, -delta.z], "before": [before.x, before.y, -before.z],
            }),
        );
    }

    fn record_fallback(&mut self, sent: Sent, edge: RoutedEdge, frame: u32, reason: &'static str) {
        self.ack = Ack {
            frame: sent.frame,
            job: sent.job,
            edge: edge.edge,
            ..Ack::default()
        };
        latency_probe::mark_detail(
            "PhaseFallback",
            frame,
            sent.job,
            [0.0; 3],
            json!({
                "edge": edge.edge, "generation": sent.generation, "targetFrame": sent.frame, "reason": reason,
            }),
        );
    }
}

fn phase_ack_payload(message: &str) -> Option<serde_json::Value> {
    phase_payload(message, "LOCOMOTION_PHASE_ACK ")
}

fn phase_payload(message: &str, prefix: &str) -> Option<serde_json::Value> {
    let message = message.strip_prefix("LOG ").unwrap_or(message);
    // The QuickJS console quotes a string argument. The browser sandbox leaves it bare.
    let decoded;
    let message = if message
        .strip_prefix('"')
        .is_some_and(|body| body.starts_with(prefix))
    {
        decoded = serde_json::from_str::<String>(message).ok()?;
        decoded.as_str()
    } else {
        message
    };
    let body = message
        .strip_prefix(prefix)
        .filter(|body| body.len() <= 512)?;
    serde_json::from_str(body).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ack_from_both_web_scene_consoles() {
        let bare = r#"LOCOMOTION_PHASE_ACK {"frame":924,"generation":10,"job":84,"edge":1,"committed":false,"requestedZ":null,"terminalZ":0}"#;
        let expected = json!({
            "frame": 924, "generation": 10, "job": 84, "edge": 1,
            "committed": false, "requestedZ": null, "terminalZ": 0,
        });
        let quick_js = format!("LOG {}", serde_json::to_string(bare).unwrap());
        assert_eq!(phase_ack_payload(&quick_js), Some(expected.clone()));
        assert_eq!(
            phase_ack_payload(&format!("LOG {bare}")),
            Some(expected.clone())
        );
        assert_eq!(phase_ack_payload(bare), Some(expected));
        assert!(phase_ack_payload(&format!("WARN {bare}")).is_none());
    }
}
