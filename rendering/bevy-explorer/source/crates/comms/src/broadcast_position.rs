use alloy_core::primitives::Address;
use bevy::prelude::*;

use common::{
    dynamics::landed,
    movement_clip::ClipMotion,
    sets::PostUpdateSets,
    structs::{
        AvatarDynamicState, GroundCarry, HeadSync, LocalFilePathsClip, LocomotionSpeeds, MoveKind,
        PointAtSync, PrimaryUser, SceneDrivenAnim, SceneDrivenAnimationRequest,
    },
};
use dcl_component::{
    proto_components::kernel::comms::rfc4,
    transform_and_parent::{DclQuat, DclTranslation},
};
use wallet::Wallet;

use crate::{
    anim_announce::{Announcement, ClipAnnouncer},
    broadcast, broadcast_to,
    global_crdt::PulseCarriesSceneAnimation,
    movement_animation::{wire_animation, JumpCount},
    pulse::movement_pacing::{Change, MovementPacer, REST_SPEED},
    BroadcastTarget,
};

use super::Transport;

pub struct BroadcastPositionPlugin;

impl Plugin for BroadcastPositionPlugin {
    fn build(&self, app: &mut App) {
        // The player's movement writes its pose and velocity in `PostUpdate`; once they have
        // propagated, the frame goes out with that pose, velocity and time stamp, of one frame.
        app.add_systems(
            PostUpdate,
            broadcast_position.in_set(PostUpdateSets::Broadcast),
        );
    }
}

// Re-send the anim hash pair in the standalone packet at least this often so late joiners pick
// up the active clip.
const ANIM_URN_KEEPALIVE: f64 = 1.0;
// A head-yaw or head-pitch change beyond this threshold (in degrees) breaks the idle
// keepalive and gets the next packet sent at the next regular slot (see `MovementPacer`).
// Three degrees exceeds one 7-bit Pulse angle step (360 / 127 degrees). A smaller
// turn can still cross a wire step. It travels with the next movement or keepalive packet.
const HEAD_SYNC_EPSILON_DEG: f32 = 3.0;
// A change of the clip's playback speed by more than this fraction (of 1 for a slower clip) breaks
// the idle keepalive and goes out at the next regular slot; a smaller one rides the next send.
const ANIM_SPEED_EPSILON: f32 = 0.03;
// A move since the last send of at least this, in metres, goes out at the next regular slot: half
// the Pulse position step (16 m in 255 steps, 6.3 cm), so a pose that crosses a step on the wire
// goes out with it rather than with the keepalive.
const POSITION_DEAD_ZONE_M: f32 = 0.03;
// A change of velocity since the last send of at least this, in m/s, goes out at the next regular
// slot, so the slow tail of a stop is sent rather than left to the keepalive.
const VELOCITY_DEAD_ZONE: f32 = 0.05;

#[derive(Default)]
struct LastAnim {
    // The scene and content hash of the clip the last send carried, so clip transitions are
    // detected against it.
    sent_clip: Option<(String, String)>,
    // Whether the Pulse server carried the animation on the last frame.
    over_pulse: bool,
    // For the standalone packet, sent while the Pulse server does not carry the animation: decides
    // which sends carry the hash pair or the clear (change, repeats, keepalive).
    announcer: ClipAnnouncer,
    // Monotonic sequence of the standalone packets, for the receiver to order them by.
    sequence: u32,
    // Latched seek from the scene. The scene publishes `seek` for a single frame;
    // we hold it here until a broadcast goes out so we don't miss it between the
    // regular (`REGULAR_SPACING_SECONDS`) and idle keepalive broadcast intervals.
    pending_seek: Option<f32>,
    // Latched sound content hashes from the scene. Accumulated across frames so
    // single-frame sound triggers still make it out on the next broadcast; drained
    // on send.
    pending_sounds: Vec<String>,
    // Previous frame's sound list, used to avoid re-latching the same list multiple
    // times when the scene holds it across frames between broadcasts.
    last_seen_sounds: Vec<String>,
    // The playback the last send carried for the active clip: speed, transition, loop, idle.
    sent_playback: Option<(f32, f32, bool, bool)>,
    // The motion the last send was made in.
    sent_motion: ClipMotion,
    jump_count: JumpCount,
    // The player's own vertical speed, as the animation fields read it: a fall held past the
    // touchdown keeps the speed it had in the air, or falls faster.
    vertical_speed: f32,
    // Whether the previous frame held a fall past the touchdown.
    fall_held: bool,
    // The landing that ends a held fall is sent until this time: infinite until it has gone out.
    landing_until: f64,
    // The jump count of the last send.
    sent_jump_count: u32,
}

/// How long the landing at the end of a held fall is sent, in seconds, when a jump follows at once.
/// The Pulse server passes on a player's latest state every 50 ms at its fastest
/// (`PULSE_SIMULATION_STEPS_MS`), so a shorter one could be gone before any player gets it. The
/// half tick more is for a landing that takes longer to arrive than the jump after it.
const LANDING_SECONDS: f64 = 0.075;

/// What the local player's client has on one frame, for [`PositionSender::frame`].
pub struct PlayerFrame<'a> {
    /// The engine clock, in seconds.
    pub time: f64,
    pub translation: Vec3,
    pub rotation: Quat,
    pub dynamics: &'a AvatarDynamicState,
    /// The animation a scene plays on the player, if any.
    pub scene_anim: Option<&'a SceneDrivenAnimationRequest>,
    /// The answer to sending that animation's local file paths, when a local dev server serves it
    /// ([`SceneDrivenAnimationRequest::goes_out`]).
    pub local_clip: Option<&'a LocalFilePathsClip>,
    pub head_sync: HeadSync,
    pub point_at: PointAtSync,
    pub speeds: LocomotionSpeeds,
    /// The velocity the ground under the player carries it at ([`GroundCarry`]): the velocity
    /// sent is the player's own plus this, so it explains the travel between two sent positions.
    /// The gait and the falling flags are still read from the player's own velocity.
    pub ground_carry: Vec3,
    /// Whether the Pulse server carries the scene-driven animation
    /// ([`PulseCarriesSceneAnimation`]).
    pub over_pulse: bool,
}

/// What one sent frame puts on the wire.
pub struct Outgoing {
    /// The movement, for Pulse. It carries the scene-driven animation while the Pulse server does.
    pub movement: rfc4::Movement,
    /// The standalone scene-driven animation packet, for the avatar renderers, while the Pulse
    /// server does not carry the animation and there is animation state to send.
    pub scene_driven_animation: Option<rfc4::SceneDrivenAnimation>,
    /// The player's position in wire coordinates, for Archipelago.
    pub dcl_position: DclTranslation,
}

/// The local player's sender from frame to frame: which frames go out and what each carries.
/// `broadcast_position` hands what it returns to the transports.
#[derive(Default)]
pub struct PositionSender {
    last_position: (Vec3, Quat, Vec3),
    last_head_sync: HeadSync,
    last_point_at: PointAtSync,
    pacer: MovementPacer,
    last_anim: LastAnim,
}

impl PositionSender {
    /// What goes out on `frame`, or `None` when the frame is not sent. `origin` names the player
    /// on the animation packet; it is asked only when that packet goes out.
    pub fn frame(
        &mut self,
        frame: PlayerFrame,
        origin: impl FnOnce() -> Option<Address>,
    ) -> Option<Outgoing> {
        let PlayerFrame {
            time,
            translation,
            rotation,
            dynamics,
            scene_anim,
            local_clip,
            head_sync,
            point_at,
            speeds,
            ground_carry,
            over_pulse,
        } = frame;
        // A withheld clip still decides the motion sent (glide state, jump count); its hashes,
        // sounds, seek and playback do not go out.
        let played_anim = scene_anim;
        let scene_anim = scene_anim.filter(|anim| anim.goes_out(local_clip));
        // What is sent as the velocity: the player's own with the ground's.
        let sent_velocity = dynamics.velocity + ground_carry;
        let last_anim = &mut self.last_anim;

        // Latch any single-frame seek from the scene so we still send it even if the
        // broadcast cadence skipped the frame it was published on.
        if let Some(seek) = scene_anim.and_then(|a| a.usable_seek()) {
            last_anim.pending_seek = Some(seek);
        }

        // Latch new sound triggers from the scene. Scene owns the lifecycle: a new list
        // (including a one-frame write that clears next frame) gets accumulated once per
        // transition. Holding the same list across frames doesn't re-latch. A withheld clip's list
        // is seen but not latched, so one still held when the clip goes out is not sent as new.
        let current_sounds: &[String] = played_anim.map(|a| a.sounds.as_slice()).unwrap_or(&[]);
        if current_sounds != last_anim.last_seen_sounds.as_slice() {
            if scene_anim.is_some() {
                last_anim
                    .pending_sounds
                    .extend(current_sounds.iter().cloned());
            }
            last_anim.last_seen_sounds = current_sounds.to_vec();
        }

        // the jump count updates every frame, before the send pacing, so that a jump clip shorter
        // than the broadcast interval still counts
        let motion = match played_anim {
            Some(anim) if anim.movement_scene => ClipMotion::of_clip(&anim.src),
            Some(anim) => ClipMotion::of_other_scene_clip(&anim.src),
            None => ClipMotion::of_move_kind(dynamics.move_kind),
        };
        // The movement scene plays the landing a tick or two after the engine's touchdown. Until
        // then the player is sent still in its fall: receivers end a fall at the first state on
        // the ground, so a stun sent after it would not start the hard landing.
        let touched_down = landed(dynamics.ground_height);
        let fall_held = touched_down && motion.may_land_hard();
        last_anim.vertical_speed = if fall_held {
            last_anim.vertical_speed.min(dynamics.velocity.y)
        } else {
            dynamics.velocity.y
        };
        // A held fall can end in a jump, with no landing clip and the feet already off the ground.
        // Receivers start a jump when the count rises, so the landing goes out first, at 0. An air
        // jump and a glider need none: they raise the count to 2 from the air.
        if last_anim.fall_held
            && !fall_held
            && motion.jumps() < 2
            && (touched_down || motion.jumps() == 1)
        {
            last_anim.landing_until = f64::INFINITY;
        }
        // A fall taken up again, as where a bump broke a slide off a steep face, has not landed.
        if motion.may_land_hard() {
            last_anim.landing_until = 0.0;
        }
        last_anim.fall_held = fall_held;
        let landing = time < last_anim.landing_until;
        let grounded = landing || (touched_down && !fall_held);
        let jump_count = last_anim
            .jump_count
            .update(grounded, motion, dynamics.jump_time > 0.0);
        let jump_count = if landing { 0 } else { jump_count };

        // An anim change (e.g. jump → idle on landing) must go out promptly: when the
        // player comes to rest, velocity/position stop changing, and without this
        // bypass the transition would wait on the idle keepalive (`IDLE_KEEPALIVE_SECONDS`).
        let current_hashes = scene_anim.map(|a| (a.scene_hash.clone(), a.content_hash.clone()));
        // The clip goes out again when its carrier changes: the new one has not been sent it, and
        // the Pulse server drops the clip of a connection it lost.
        if over_pulse != last_anim.over_pulse {
            last_anim.over_pulse = over_pulse;
            last_anim.sent_clip = None;
        }
        let anim_changed = current_hashes != last_anim.sent_clip;
        // The end of a held fall, either end of a stun and a jump: a withheld clip does not tell
        // them, and a jump sent as a landing first starts when its clip already plays.
        let stunned = |motion| motion == ClipMotion::Stunned;
        let motion_changed = stunned(motion) != stunned(last_anim.sent_motion)
            || (grounded && last_anim.sent_motion.may_land_hard())
            || jump_count > last_anim.sent_jump_count;
        // Toggling either enabled flag, or a yaw/pitch delta past the threshold, breaks the
        // keepalive and goes out at the next regular slot. Sub-threshold drift just rides the
        // 1Hz keepalive.
        let last_head_sync = &self.last_head_sync;
        let head_changed = head_sync.yaw_enabled != last_head_sync.yaw_enabled
            || head_sync.pitch_enabled != last_head_sync.pitch_enabled
            || (head_sync.yaw_deg - last_head_sync.yaw_deg).abs() > HEAD_SYNC_EPSILON_DEG
            || (head_sync.pitch_deg - last_head_sync.pitch_deg).abs() > HEAD_SYNC_EPSILON_DEG;
        // Point-at toggling or any non-trivial coord change breaks the keepalive.
        // No degree-style threshold: target coords can move continuously when the
        // user drags, and the receiver visually integrates whatever it gets.
        let last_point_at = &self.last_point_at;
        let point_at_changed = point_at.is_pointing != last_point_at.is_pointing
            || (point_at.is_pointing
                && (point_at.target_world - last_point_at.target_world).length_squared() > 0.01);
        // A change of the active clip's playback that the next send would carry. Tilt needs no
        // check of its own: it is part of `rotation`, and any rotation change is movement.
        let playback = scene_anim.map(|a| {
            (
                a.usable_speed(),
                a.usable_transition_seconds(),
                a.r#loop,
                a.idle,
            )
        });
        let playback_changed = match (playback, last_anim.sent_playback) {
            (
                Some((speed, transition, r#loop, idle)),
                Some((sent_speed, sent_transition, sent_loop, sent_idle)),
            ) => {
                (speed - sent_speed).abs() > ANIM_SPEED_EPSILON * sent_speed.abs().max(1.0)
                    || transition != sent_transition
                    || r#loop != sent_loop
                    || idle != sent_idle
            }
            (current, sent) => current.is_some() != sent.is_some(),
        };
        // Pending seeks and sounds and playback changes are ordinary movement, not edges: they ride
        // the next regular slot. The latches above already hold the
        // most recent seek and every sound since the last send.
        let last_position = &self.last_position;
        let velocity_change = (sent_velocity - last_position.2).length();
        let moved = (translation - last_position.0).length_squared()
            >= POSITION_DEAD_ZONE_M * POSITION_DEAD_ZONE_M
            || rotation != last_position.1
            || velocity_change >= VELOCITY_DEAD_ZONE
            || last_anim.pending_seek.is_some()
            || !last_anim.pending_sounds.is_empty()
            || playback_changed
            || (!over_pulse && last_anim.announcer.repeat_pending())
            || head_changed
            || point_at_changed;
        // A new clip or motion, or a velocity change no ordinary acceleration makes (a jump
        // impulse, a landing, an abrupt start, stop or turn), goes out on the frame it happens;
        // the rest waits for its slot. The flags a packet carries are computed for the frame that
        // is sent, so they travel with the edge.
        let change =
            Change::since_last_send(anim_changed || motion_changed, velocity_change, moved);
        if !self.pacer.should_send(time, change) {
            return None;
        }

        let dcl_position = DclTranslation::from_bevy_translation(translation);

        // Scene-driven animation rider, attached while a clip plays; its absence tells the Pulse
        // server none does. It names the clip by its hashes on every send: the Pulse transport
        // registers them once and sends an index. `playback_time` is only sent when the scene
        // explicitly requested a seek.
        let (scene_hash, content_hash) = current_hashes.clone().unzip();
        last_anim.sent_clip = current_hashes;

        // as this client plays them, so another player's client can play them too
        let speed = scene_anim.map(|a| a.usable_speed());
        let transition_seconds = scene_anim.map(|a| a.usable_transition_seconds());
        let r#loop = scene_anim.map(|a| a.r#loop);
        let idle = scene_anim.map(|a| a.idle);
        // Render-only lean, carried so remotes can bank a tilted avatar. Rides along with an
        // active anim, like speed/loop; receivers compose it on top of the yaw in rotation_y.
        // Derived from the same composed rotation we extract yaw from above — `apply_rotation`
        // baked the lean in as `from_euler(YXZ, yaw, pitch, roll)`, so `.1`/`.2` recover it.
        let (tilt_pitch, tilt_roll) = match scene_anim {
            Some(_) => {
                let (_, pitch, roll) = rotation.to_euler(bevy::math::EulerRot::YXZ);
                (Some(pitch.to_degrees()), Some(roll.to_degrees()))
            }
            None => (None, None),
        };
        // The latch above already mirrors the freshest `seek` seen since the last
        // broadcast. Only send if there's an active anim to apply it to.
        let playback_time = scene_anim.and(last_anim.pending_seek.take());
        // Drain pending sounds on every broadcast. Sounds depend on `scene_hash` to
        // identify their host scene, so only ship them while an anim is active.
        let sound_content_hashes = if scene_anim.is_some() {
            std::mem::take(&mut last_anim.pending_sounds)
        } else {
            last_anim.pending_sounds.clear();
            Vec::new()
        };

        last_anim.sent_playback = playback;
        last_anim.sent_motion = motion;
        last_anim.sent_jump_count = jump_count;
        if landing {
            last_anim.landing_until = last_anim.landing_until.min(time + LANDING_SECONDS);
        }
        let rider = rfc4::SceneDrivenAnimation {
            scene_hash,
            content_hash,
            speed,
            playback_time,
            transition_seconds,
            r#loop,
            sound_content_hashes,
            idle,
            tilt_pitch,
            tilt_roll,
            ..Default::default()
        };
        // Over Pulse the animation rides the movement. A Pulse server that does not carry it
        // leaves the standalone packet: the hash pair is sent on a transition (an empty
        // `scene_hash` clears a prior clip), repeated on the next sends so one lost datagram
        // doesn't leave a stale clip, and re-sent every ANIM_URN_KEEPALIVE seconds while active so
        // late joiners pick it up (see `ClipAnnouncer`). The packet goes out only when there is
        // something to say.
        let (scene_driven_animation, standalone_animation) = if over_pulse {
            (scene_anim.map(|_| rider), None)
        } else {
            let LastAnim {
                announcer,
                sent_clip,
                ..
            } = &mut *last_anim;
            let (scene_hash, content_hash) =
                match announcer.announce(time, sent_clip.as_ref(), ANIM_URN_KEEPALIVE) {
                    Announcement::Clip((scene, content)) => {
                        (Some(scene.clone()), Some(content.clone()))
                    }
                    Announcement::Clear => (Some(String::new()), None),
                    Announcement::Nothing => (None, None),
                };
            let standalone = (scene_anim.is_some() || scene_hash.is_some()).then(|| {
                last_anim.sequence = last_anim.sequence.wrapping_add(1);
                rfc4::SceneDrivenAnimation {
                    scene_hash,
                    content_hash,
                    origin_address: origin().map(|a| format!("{a:#x}")),
                    sequence: Some(last_anim.sequence),
                    ..rider
                }
            });
            (None, standalone)
        };

        let own_velocity = dynamics.velocity.with_y(self.last_anim.vertical_speed);
        let animation = wire_animation(own_velocity, &speeds, grounded, motion, jump_count);

        let movement = rfc4::Movement {
            timestamp: time as f32,
            position_x: dcl_position.0[0],
            position_y: dcl_position.0[1],
            position_z: dcl_position.0[2],
            // Yaw in [0, 360). Pulse quantizes rotation_y over [0, 360] on the delta tier, so a
            // negative angle clamps to 0 there and freezes remote rotation. The receiver maps it
            // back with `from_rotation_y(-rotation_y)`.
            rotation_y: (-rotation.to_euler(bevy::math::EulerRot::YXZ).0.to_degrees())
                .rem_euclid(360.0),
            // Raw velocity, which Pulse quantizes server-side.
            // z is negated to match the receiver's `-velocity_z` DCL-space flip.
            velocity_x: sent_velocity.x,
            velocity_y: sent_velocity.y,
            velocity_z: -sent_velocity.z,
            is_emoting: dynamics.move_kind == MoveKind::Emote,
            // Interpolation hint other clients read; this sender never teleports through it.
            is_instant: false,
            head_ik_yaw_enabled: head_sync.yaw_enabled,
            head_ik_pitch_enabled: head_sync.pitch_enabled,
            head_yaw: head_sync.yaw_deg,
            head_pitch: head_sync.pitch_deg,
            point_at_x: point_at.target_world.x,
            point_at_y: point_at.target_world.y,
            point_at_z: point_at.target_world.z,
            is_pointing_at: point_at.is_pointing,
            // Rides the movement, so the clip reaches other players with the position it was
            // played at.
            scene_driven_animation,
            // Receive-side only (the Pulse decoder stamps it); never set on the send path, so it
            // stays out of the serialized packet.
            position_precision: None,
            ..animation
        };

        self.last_position = (translation, rotation, sent_velocity);
        self.last_head_sync = head_sync;
        self.last_point_at = point_at;
        self.pacer
            .record_send(time, sent_velocity.length() < REST_SPEED);
        Some(Outgoing {
            movement,
            scene_driven_animation: standalone_animation,
            dcl_position,
        })
    }
}

/// Sends the local player's frame, at the end of the frame, when the pacing lets it go.
fn broadcast_position(
    player: Query<
        (
            &GlobalTransform,
            &AvatarDynamicState,
            Option<&SceneDrivenAnim>,
            Option<&LocalFilePathsClip>,
            Option<&HeadSync>,
            Option<&PointAtSync>,
            Option<&LocomotionSpeeds>,
            Option<&GroundCarry>,
        ),
        With<PrimaryUser>,
    >,
    transports: Query<&Transport>,
    mut sender: Local<PositionSender>,
    mut last_index: Local<u32>,
    time: Res<Time>,
    wallet: Res<Wallet>,
    over_pulse: Res<PulseCarriesSceneAnimation>,
) {
    // An authoritative server has no avatar to announce — hammurabi's reportPosition is
    // a no-op. Suppress so clients never see a ghost server player.
    if common::structs::server_mode() {
        return;
    }
    let Ok((player, dynamics, scene_anim, local_clip, head_sync, point_at, speeds, carry)) =
        player.single()
    else {
        return;
    };
    let (_, rotation, translation) = player.to_scale_rotation_translation();
    let frame = PlayerFrame {
        time: time.elapsed_secs_f64(),
        translation,
        rotation,
        dynamics,
        scene_anim: scene_anim.and_then(|s| s.active.as_ref()),
        local_clip,
        head_sync: head_sync.copied().unwrap_or_default(),
        point_at: point_at.copied().unwrap_or_default(),
        speeds: speeds.copied().unwrap_or_default(),
        ground_carry: carry.map_or(Vec3::ZERO, |carry| carry.velocity),
        over_pulse: over_pulse.0,
    };
    let Some(Outgoing {
        movement: movement_uncompressed,
        scene_driven_animation: standalone_animation,
        dcl_position,
    }) = sender.frame(frame, || wallet.address())
    else {
        return;
    };

    debug!("sending movement: {movement_uncompressed:?}");

    // Movement rides each rfc4 packet to exactly its consumer: `Movement` to Pulse alone (its routing
    // transport bridges it into a `PlayerStateInput`), and `Position` to Archipelago, which clusters
    // islands from it. Every realm is a Pulse realm, so no byte transport carries avatar state — a
    // peer that can't be reached over Pulse can't be reached at all.
    let dcl_rotation = DclQuat::from_bevy_quat(rotation);
    let position_packet = rfc4::Packet {
        message: Some(rfc4::packet::Message::Position(rfc4::Position {
            index: *last_index,
            position_x: dcl_position.0[0],
            position_y: dcl_position.0[1],
            position_z: dcl_position.0[2],
            rotation_x: dcl_rotation.0[0],
            rotation_y: dcl_rotation.0[1],
            rotation_z: dcl_rotation.0[2],
            rotation_w: dcl_rotation.0[3],
        })),
        protocol_version: 100,
    };
    broadcast(
        transports.iter(),
        BroadcastTarget::PULSE,
        true,
        movement_uncompressed,
    );
    broadcast_to(
        transports.iter(),
        BroadcastTarget::ARCHIPELAGO,
        true,
        &position_packet,
    );
    *last_index = last_index.wrapping_add(1);

    // To the avatar renderers that carry it: LiveKit and the websocket dev server.
    if let Some(anim) = standalone_animation {
        let packet = rfc4::Packet {
            message: Some(rfc4::packet::Message::SceneDrivenAnimation(anim)),
            protocol_version: 100,
        };
        broadcast_to(
            transports.iter(),
            BroadcastTarget::WEBSOCKET | BroadcastTarget::LIVEKIT,
            true,
            &packet,
        );
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::time::Duration;

    use bevy::time::{TimePlugin, TimeUpdateStrategy};
    use common::structs::{PermissionState, SceneDrivenAnimationRequest};
    use prost::Message as _;
    use tokio::sync::mpsc;

    use super::*;
    use crate::TransportType;

    /// The scene animation the player's client sends other players when its scene asks for
    /// `request`.
    fn sent_animation(request: SceneDrivenAnimationRequest) -> rfc4::SceneDrivenAnimation {
        sent_packets(request, true)
            .into_iter()
            .find_map(|message| match message {
                rfc4::packet::Message::Movement(movement) => movement.scene_driven_animation,
                _ => None,
            })
            .expect("the scene animation goes out with the movement")
    }

    /// What the player's client sends on its first frame while its scene asks for `request`: to
    /// the Pulse transport when the Pulse server carries the animation, to a LiveKit room when
    /// it does not.
    fn sent_packets(
        request: SceneDrivenAnimationRequest,
        over_pulse: bool,
    ) -> Vec<rfc4::packet::Message> {
        sent_for(
            SceneDrivenAnim {
                active: Some(SceneDrivenAnimationRequest {
                    scene_hash: "bafyscene".to_owned(),
                    content_hash: "bafywalk".to_owned(),
                    r#loop: true,
                    ..request
                }),
            },
            over_pulse,
        )
    }

    /// What the client of a player that also has `player` sends on its first frame, as
    /// [`sent_packets`].
    fn sent_for(player: impl Bundle, over_pulse: bool) -> Vec<rfc4::packet::Message> {
        let mut app = App::new();
        app.add_plugins(TimePlugin)
            .init_resource::<Wallet>()
            .insert_resource(PulseCarriesSceneAnimation(over_pulse))
            .add_plugins(BroadcastPositionPlugin);
        let context = app.world_mut().spawn_empty().id();
        let (sender, mut sent) = mpsc::channel(16);
        app.world_mut().spawn(Transport {
            transport_type: if over_pulse {
                TransportType::Pulse
            } else {
                TransportType::Livekit
            },
            sender,
            control: None,
            context,
        });
        app.world_mut().spawn((
            PrimaryUser::default(),
            GlobalTransform::default(),
            AvatarDynamicState::default(),
            player,
        ));
        app.update();

        std::iter::from_fn(|| sent.try_recv().ok())
            .filter_map(|message| message.message.to_rfc4())
            .filter_map(|bytes| rfc4::Packet::decode(bytes.as_slice()).ok())
            .filter_map(|packet| packet.message)
            .collect()
    }

    /// a Pulse server that does not carry the animation leaves the standalone packet: it goes to
    /// the room, naming the clip, its sender and its place in the sequence
    #[test]
    fn without_pulse_support_the_animation_goes_out_in_its_own_packet() {
        let sent = sent_packets(SceneDrivenAnimationRequest::default(), false);
        let [rfc4::packet::Message::SceneDrivenAnimation(animation)] = sent.as_slice() else {
            panic!("{sent:?}");
        };
        assert_eq!(animation.scene_hash.as_deref(), Some("bafyscene"));
        assert_eq!(animation.content_hash.as_deref(), Some("bafywalk"));
        assert_eq!(animation.sequence, Some(1));
        assert_eq!(animation.r#loop, Some(true));
    }

    /// the slide and the stun of the movement scene's clip leave in the movement itself, for the
    /// players whose client draws no scene clip
    #[test]
    fn a_slide_and_a_stun_go_out_in_the_movement() {
        for (clip, slide_blend, stunned) in [
            ("Slide.glb", 1.0, false),
            ("Hard_Landing_Enter.glb", 0.0, true),
            ("Hard_Landing_Loop.glb", 0.0, true),
            ("Idle.glb", 0.0, false),
        ] {
            let sent = sent_packets(
                SceneDrivenAnimationRequest {
                    src: format!("assets/animations/{clip}"),
                    movement_scene: true,
                    ..Default::default()
                },
                true,
            );
            let [rfc4::packet::Message::Movement(movement)] = sent.as_slice() else {
                panic!("{sent:?}");
            };
            assert_eq!(
                (movement.slide_blend_value, movement.is_stunned),
                (slide_blend, stunned),
                "{clip}"
            );
            assert!(movement.scene_driven_animation.is_some(), "{clip}");
        }
    }

    /// What a player sends whose frames, `fps` a second, are `frame`: the height above the ground,
    /// the vertical speed and the movement scene's clip. `scene_hash` is the scene's: a local dev
    /// server's clips are withheld. Each send with its frame.
    fn sent_over(
        fps: i32,
        scene_hash: &str,
        frame: impl Fn(i32) -> (f32, f32, &'static str),
    ) -> Vec<(i32, rfc4::Movement)> {
        let mut sender = PositionSender::default();
        (-40..20)
            .filter_map(|k| {
                let (ground_height, speed, clip) = frame(k);
                let request = SceneDrivenAnimationRequest {
                    src: format!("assets/animations/{clip}.glb"),
                    scene_hash: scene_hash.to_owned(),
                    content_hash: clip.to_owned(),
                    movement_scene: true,
                    ..Default::default()
                };
                let dynamics = AvatarDynamicState {
                    velocity: Vec3::Y * speed,
                    ground_height,
                    // the fall began with a jump
                    jump_time: 1.0,
                    ..Default::default()
                };
                let sent = sender.frame(
                    PlayerFrame {
                        time: 1.0 + f64::from(k + 40) / f64::from(fps),
                        translation: Vec3::Y * ground_height,
                        rotation: Quat::IDENTITY,
                        dynamics: &dynamics,
                        scene_anim: Some(&request),
                        local_clip: None,
                        head_sync: HeadSync::default(),
                        point_at: PointAtSync::default(),
                        speeds: LocomotionSpeeds::default(),
                        ground_carry: Vec3::ZERO,
                        over_pulse: true,
                    },
                    || None,
                )?;
                Some((k, sent.movement))
            })
            .collect()
    }

    /// What a player sends that falls in `fall`, touches the ground on frame 0 and then lands in
    /// `landing`, which the scene plays two frames after the engine's touchdown.
    fn sent_over_a_touchdown(
        fall: &'static str,
        landing: &'static str,
        scene_hash: &str,
    ) -> Vec<(i32, rfc4::Movement)> {
        sent_over(60, scene_hash, |frame| {
            let height = (12.0 / 60.0 * -frame as f32).max(0.0);
            let speed = if frame < 0 { -12.0 } else { 0.0 };
            (height, speed, if frame < 2 { fall } else { landing })
        })
    }

    /// The frames of the landing and of the jump after it in `sent`.
    fn landing_and_jump(sent: &[(i32, rfc4::Movement)]) -> (i32, i32) {
        let landing = sent.iter().position(|(_, sent)| sent.is_grounded);
        let landing = landing.expect("the landing goes out");
        assert_eq!(sent[landing].1.jump_count, 0);
        let (jump, jumping) = sent[landing..]
            .iter()
            .find(|(_, sent)| sent.jump_count > 0)
            .expect("the jump goes out");
        assert!(jumping.is_jumping && !jumping.is_grounded);
        (sent[landing].0, *jump)
    }

    /// A press just before the landing jumps on it, with no landing clip in between. Receivers
    /// start a jump when the count rises, and the server passes on one state in 50 ms: the
    /// landing goes out before the jump, for that long and half as much again.
    #[test]
    fn a_jump_out_of_a_held_fall_goes_out_after_its_landing() {
        for scene_hash in ["bafyscene", "b64-scene"] {
            // at 30 the jump's first frame is off the ground
            for fps in [60, 30] {
                let sent = sent_over(fps, scene_hash, |frame| {
                    let dt = 1.0 / fps as f32;
                    match frame {
                        ..0 => (-12.0 * dt * frame as f32, -12.0, "Long_Fall_Loop"),
                        0 | 1 => (0.0, 0.0, "Long_Fall_Loop"),
                        _ => (8.9 * dt * (frame - 1) as f32, 8.9, "Jump_Start"),
                    }
                });
                let case = format!("{scene_hash} at {fps}");
                assert!(sent.iter().any(|(k, sent)| *k < 0 && sent.jump_count == 1));
                let (landing, jump) = landing_and_jump(&sent);
                assert_eq!(landing, 2, "{case}");
                let after = f64::from(jump - 2) / f64::from(fps);
                assert!((0.0749..0.11).contains(&after), "{case}: {after}");
            }
        }
    }

    /// Abrupt changes of speed just before the touchdown spend the sends that may follow one
    /// another at once. The landing and the jump then each wait for a new one, in that order.
    #[test]
    fn a_landing_and_its_jump_wait_for_a_spent_send_budget() {
        let mut longest_wait = 0;
        // the touchdown in every frame of a regular send's spacing
        for touchdown in 0..6 {
            let sent = sent_over(60, "bafyscene", |frame| match frame - touchdown {
                before @ ..0 => {
                    let slowed = before >= -4 && before % 2 == 0;
                    let speed = if slowed { -5.0 } else { -12.0 };
                    (0.2 * -before as f32, speed, "Long_Fall_Loop")
                }
                0 | 1 => (0.0, 0.0, "Long_Fall_Loop"),
                after => (8.9 / 60.0 * (after - 1) as f32, 8.9, "Jump_Start"),
            });
            let (landing, jump) = landing_and_jump(&sent);
            let due = touchdown + 2;
            assert!(jump - landing >= 5, "{due}: {landing}, {jump}");
            // 0.2 s
            assert!(jump - due <= 12, "{due}: {landing}, {jump}");
            longest_wait = longest_wait.max(landing - due);
        }
        assert!(longest_wait > 0, "the budget was never spent");
    }

    /// An air jump off a steep face, and a glider that opens over an edge, end the held fall in
    /// the air: neither has landed.
    #[test]
    fn a_held_fall_that_goes_on_in_the_air_sends_no_landing() {
        let air_jump = sent_over(60, "bafyscene", |frame| match frame {
            ..2 => (0.17, -5.0, "Slide"),
            _ => (
                0.17 + 8.9 / 60.0 * (frame - 1) as f32,
                8.9,
                "DoubleJump_Base",
            ),
        });
        let jumped = air_jump.iter().find(|(frame, _)| *frame >= 2).unwrap();
        assert_eq!((jumped.0, jumped.1.jump_count), (2, 2));
        let glider = sent_over(60, "bafyscene", |frame| {
            let height = if frame < 2 { 0.15 } else { 5.0 };
            (height, -2.0, "Gliding_AvatarStartRig")
        });
        for (frame, sent) in air_jump.iter().chain(&glider) {
            assert!(
                !sent.is_grounded && sent.jump_count > 0,
                "{frame}: {sent:?}"
            );
        }
    }

    /// A bump breaks the contact with a steep face for a few frames, and the slide goes on, near
    /// the ground or a little above it: the landing begun in between is over, so no state is sent
    /// on the ground and sliding.
    #[test]
    fn a_slide_taken_up_again_ends_the_landing() {
        for (bump, height) in (1..6).flat_map(|bump| [(bump, 0.17), (bump, 0.25)]) {
            let case = format!("{bump} frames, {height} m");
            let sent = sent_over(60, "bafyscene", |frame| match frame {
                ..0 => (0.17, -5.0, "Slide"),
                _ if frame < bump => (0.17, -5.0, "Jump_Fall_Loop"),
                _ => (height, -5.0, "Slide"),
            });
            let after: Vec<_> = sent.iter().filter(|(frame, _)| *frame >= bump).collect();
            assert!(!after.is_empty(), "{case}");
            for (frame, sliding) in after {
                assert!(!sliding.is_grounded, "{case} at {frame}: {sliding:?}");
            }
        }
    }

    /// The ground under a face just too steep to stand on is near enough for the engine to call
    /// the player landed all the way down it.
    #[test]
    fn a_fall_held_down_a_steep_face_is_sent_at_its_speed() {
        let sent = sent_over(60, "bafyscene", |frame| {
            (0.17, -5.0 - 0.1 * (frame + 40) as f32, "Long_Fall_Loop")
        });
        for (frame, falling) in &sent {
            assert!(!falling.is_grounded, "{frame}");
            assert_eq!(falling.is_long_fall, falling.velocity_y < -8.0, "{frame}");
        }
        assert!(sent.last().unwrap().1.is_long_fall);
    }

    /// A receiver ends the fall at the first state on the ground, and then no stun starts the hard
    /// landing: the two leave in one state, as the landing's clip starts.
    #[test]
    fn a_hard_landing_goes_out_with_its_touchdown() {
        for scene_hash in ["bafyscene", "b64-scene"] {
            for fall in ["Long_Fall_Loop", "Slide", "Gliding_AvatarStartRig"] {
                let sent = sent_over_a_touchdown(fall, "Hard_Landing_Enter", scene_hash);
                let landed = sent.iter().position(|(_, sent)| sent.is_grounded);
                let landed = landed.expect("the landing goes out");
                let (frame, landing) = &sent[landed];
                assert_eq!(
                    (*frame, landing.is_stunned),
                    (2, true),
                    "{scene_hash} {fall}"
                );
                for (frame, falling) in &sent[..landed] {
                    assert!(
                        falling.is_long_fall && falling.is_falling && !falling.is_stunned,
                        "{scene_hash} {fall} at {frame}: {falling:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_landing_without_a_stun_goes_out_as_its_clip_starts() {
        for scene_hash in ["bafyscene", "b64-scene"] {
            let sent = sent_over_a_touchdown("Long_Fall_Loop", "Idle_Jump_End", scene_hash);
            let landed = sent.iter().find(|(_, sent)| sent.is_grounded).unwrap();
            assert_eq!(landed.0, 2, "{scene_hash}");
            assert!(sent.iter().all(|(_, sent)| !sent.is_stunned));
        }
    }

    /// The end of a stun at rest changes nothing else a withheld clip's player sends.
    #[test]
    fn the_end_of_a_withheld_stun_goes_out_at_once() {
        let mut sender = PositionSender::default();
        let dynamics = AvatarDynamicState::default();
        let mut sends = |time: f64, clip: &str| {
            let request = SceneDrivenAnimationRequest {
                src: format!("assets/animations/{clip}.glb"),
                scene_hash: "b64-scene".to_owned(),
                content_hash: clip.to_owned(),
                movement_scene: true,
                ..Default::default()
            };
            let frame = PlayerFrame {
                time,
                translation: Vec3::ZERO,
                rotation: Quat::IDENTITY,
                dynamics: &dynamics,
                scene_anim: Some(&request),
                local_clip: None,
                head_sync: HeadSync::default(),
                point_at: PointAtSync::default(),
                speeds: LocomotionSpeeds::default(),
                ground_carry: Vec3::ZERO,
                over_pulse: true,
            };
            sender
                .frame(frame, || None)
                .map(|sent| sent.movement.is_stunned)
        };
        assert_eq!(sends(1.0, "Hard_Landing_Loop"), Some(true));
        assert_eq!(sends(1.02, "Hard_Landing_Loop"), None);
        assert_eq!(sends(1.04, "Hard_Landing_Exit"), Some(false));
        assert_eq!(sends(1.06, "Hard_Landing_Exit"), None);
    }

    /// a local dev server's clip goes out on neither carrier, sounds and seek included, until the
    /// player allows it, while the motion it plays still sets the movement's animation
    #[test]
    fn a_withheld_clip_goes_out_as_its_motion_alone() {
        let glide = SceneDrivenAnimationRequest {
            src: "Gliding_AvatarForwardRig.glb".to_owned(),
            scene_hash: "b64-scene".to_owned(),
            content_hash: "b64-glide".to_owned(),
            movement_scene: true,
            seek: Some(0.5),
            sounds: vec!["b64-whoosh".to_owned()],
            ..Default::default()
        };
        let answered = |answer| LocalFilePathsClip {
            scene: Entity::PLACEHOLDER,
            content_hash: glide.content_hash.clone(),
            answer,
        };
        let sent = |answer: Option<PermissionState>, over_pulse| {
            let anim = SceneDrivenAnim {
                active: Some(glide.clone()),
            };
            match answer {
                Some(answer) => sent_for((anim, answered(answer)), over_pulse),
                None => sent_for(anim, over_pulse),
            }
        };
        let movement = |answer| {
            sent(answer, true)
                .into_iter()
                .find_map(|message| match message {
                    rfc4::packet::Message::Movement(movement) => Some(movement),
                    _ => None,
                })
                .expect("the movement goes out")
        };

        let shared = movement(Some(PermissionState::Resolved(true)));
        assert!(shared.scene_driven_animation.is_some());
        assert_eq!(
            shared.glide_state,
            rfc4::movement::GlideState::Gliding as i32,
            "the clip says the glide"
        );
        for answer in [
            None,
            Some(PermissionState::Pending),
            Some(PermissionState::Resolved(false)),
        ] {
            assert_eq!(
                movement(answer),
                rfc4::Movement {
                    scene_driven_animation: None,
                    ..shared.clone()
                },
                "{answer:?}"
            );
            let sent = sent(answer, false);
            assert!(
                !sent.iter().any(|message| matches!(
                    message,
                    rfc4::packet::Message::SceneDrivenAnimation(_)
                )),
                "{answer:?}: {sent:?}"
            );
        }
        let sent = sent(Some(PermissionState::Resolved(true)), false);
        assert!(
            sent.iter()
                .any(|message| matches!(message, rfc4::packet::Message::SceneDrivenAnimation(_))),
            "an allowed clip goes out in its own packet: {sent:?}"
        );
    }

    /// a sound the scene still holds when its withheld clip is allowed is not sent as a new one;
    /// a sound it starts after is
    #[test]
    fn a_sound_held_across_a_withheld_clip_being_allowed_is_not_replayed() {
        let whoosh = SceneDrivenAnimationRequest {
            scene_hash: "b64-scene".to_owned(),
            content_hash: "b64-glide".to_owned(),
            sounds: vec!["b64-whoosh".to_owned()],
            ..Default::default()
        };
        let thud = SceneDrivenAnimationRequest {
            sounds: vec!["b64-thud".to_owned()],
            ..whoosh.clone()
        };
        let answered = |answer| LocalFilePathsClip {
            scene: Entity::PLACEHOLDER,
            content_hash: whoosh.content_hash.clone(),
            answer,
        };
        let pending = answered(PermissionState::Pending);
        let allowed = answered(PermissionState::Resolved(true));
        let dynamics = AvatarDynamicState::default();
        let mut sender = PositionSender::default();
        let mut sounds_sent =
            |time: f64, request: &SceneDrivenAnimationRequest, local_clip: &LocalFilePathsClip| {
                sender
                    .frame(
                        PlayerFrame {
                            time,
                            translation: Vec3::ZERO,
                            rotation: Quat::IDENTITY,
                            dynamics: &dynamics,
                            scene_anim: Some(request),
                            local_clip: Some(local_clip),
                            head_sync: HeadSync::default(),
                            point_at: PointAtSync::default(),
                            speeds: LocomotionSpeeds::default(),
                            ground_carry: Vec3::ZERO,
                            over_pulse: true,
                        },
                        || None,
                    )
                    .and_then(|sent| sent.movement.scene_driven_animation)
                    .map(|anim| anim.sound_content_hashes)
            };
        sounds_sent(0.0, &whoosh, &pending);
        assert_eq!(
            sounds_sent(0.2, &whoosh, &allowed),
            Some(vec![]),
            "the clip goes out"
        );
        assert_eq!(
            sounds_sent(0.4, &thud, &allowed),
            Some(vec!["b64-thud".to_owned()])
        );
    }

    /// A player that moves 1 m every frame, as the player's movement moves it: in `PostUpdate`,
    /// before the transforms propagate. Frames last 100 ms, so each one has a regular slot. The
    /// send set runs after the propagation, as `scene_runner` configures it.
    pub(crate) fn app_moving_the_player() -> App {
        let mut app = App::new();
        app.add_plugins((TimePlugin, TransformPlugin))
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
                100,
            )))
            .configure_sets(
                PostUpdate,
                PostUpdateSets::Broadcast.after(TransformSystem::TransformPropagate),
            )
            .init_resource::<Wallet>()
            .init_resource::<PulseCarriesSceneAnimation>()
            .add_plugins(BroadcastPositionPlugin)
            .add_systems(
                PostUpdate,
                move_the_player.before(TransformSystem::TransformPropagate),
            );
        app.world_mut().spawn((
            PrimaryUser::default(),
            Transform::default(),
            AvatarDynamicState::default(),
        ));
        app
    }

    /// Puts the player at x = the number of the frame.
    fn move_the_player(
        mut player: Query<&mut Transform, With<PrimaryUser>>,
        mut frame: Local<f32>,
    ) {
        *frame += 1.0;
        for mut transform in &mut player {
            transform.translation.x = *frame;
        }
    }

    /// A frame goes out with the pose the player's movement wrote in that frame, not the frame
    /// before's: the pose, the velocity and the time stamp are of one frame.
    #[test]
    fn a_sent_frame_carries_the_pose_of_its_own_frame() {
        let mut app = app_moving_the_player();
        let context = app.world_mut().spawn_empty().id();
        let (sender, mut out) = mpsc::channel(16);
        app.world_mut().spawn(Transport {
            transport_type: TransportType::Archipelago,
            sender,
            control: None,
            context,
        });
        let mut sent = 0;
        for frame in 1..=10 {
            app.update();
            let positions: Vec<rfc4::Position> = std::iter::from_fn(|| out.try_recv().ok())
                .filter_map(|message| message.message.to_rfc4())
                .filter_map(|bytes| rfc4::Packet::decode(bytes.as_slice()).ok())
                .filter_map(|packet| match packet.message {
                    Some(rfc4::packet::Message::Position(position)) => Some(position),
                    _ => None,
                })
                .collect();
            for position in &positions {
                assert_eq!(position.position_x, frame as f32, "frame {frame}");
            }
            sent += positions.len();
        }
        assert!(sent >= 9, "{sent} of 10 frames went out");
    }

    /// Whether the sender sends at `time` a player `x` m east, moving east at `speed` m/s.
    fn sends(sender: &mut PositionSender, time: f64, x: f32, speed: f32) -> bool {
        let dynamics = AvatarDynamicState {
            velocity: Vec3::X * speed,
            ..Default::default()
        };
        sender
            .frame(
                PlayerFrame {
                    time,
                    translation: Vec3::X * x,
                    rotation: Quat::IDENTITY,
                    dynamics: &dynamics,
                    scene_anim: None,
                    local_clip: None,
                    head_sync: HeadSync::default(),
                    point_at: PointAtSync::default(),
                    speeds: LocomotionSpeeds::default(),
                    ground_carry: Vec3::ZERO,
                    over_pulse: false,
                },
                || None,
            )
            .is_some()
    }

    /// a move of 4 cm or a creep of 0.07 m/s goes out at the next regular slot, not with the
    /// keepalive a second later; 2 cm does not
    #[test]
    fn a_small_move_or_a_slow_creep_goes_out_at_the_next_slot() {
        let mut sender = PositionSender::default();
        assert!(sends(&mut sender, 0.0, 0.0, 0.0));
        assert!(sends(&mut sender, 0.2, 0.04, 0.0));
        assert!(!sends(&mut sender, 0.4, 0.06, 0.0));
        assert!(sends(&mut sender, 0.6, 0.06, 0.07));
    }

    /// a player standing in a clip sends it at once when the Pulse server carries the animation
    /// again (a reconnect), not with the keepalive: the server dropped it with the connection
    #[test]
    fn a_playing_clip_goes_out_at_once_when_its_carrier_changes() {
        let clip = SceneDrivenAnimationRequest {
            scene_hash: "bafyscene".to_owned(),
            content_hash: "bafywalk".to_owned(),
            r#loop: true,
            ..Default::default()
        };
        let dynamics = AvatarDynamicState::default();
        let mut sender = PositionSender::default();
        let mut sends = |time: f64, over_pulse: bool| {
            sender
                .frame(
                    PlayerFrame {
                        time,
                        translation: Vec3::ZERO,
                        rotation: Quat::IDENTITY,
                        dynamics: &dynamics,
                        scene_anim: Some(&clip),
                        local_clip: None,
                        head_sync: HeadSync::default(),
                        point_at: PointAtSync::default(),
                        speeds: LocomotionSpeeds::default(),
                        ground_carry: Vec3::ZERO,
                        over_pulse,
                    },
                    || None,
                )
                .is_some()
        };
        assert!(sends(0.0, true));
        assert!(!sends(0.3, true), "standing waits for the keepalive");
        // the connection is lost, then accepted again
        sends(0.4, false);
        assert!(sends(0.6, true));
    }

    /// a walk that stops sends the rest again 0.1, 0.3 and 0.7 s after the stop, then the
    /// keepalive a second after the last repeat
    #[test]
    fn a_stop_goes_out_again_then_the_keepalive() {
        let mut sender = PositionSender::default();
        for step in 0..5 {
            let time = step as f64 * 0.1;
            assert!(sends(&mut sender, time, 1.5 * time as f32, 1.5), "{time}");
        }
        assert!(sends(&mut sender, 0.5, 0.7, 0.0), "the stop");
        let mut sent = Vec::new();
        let mut time = 0.5;
        for _ in 0..120 {
            time += 1.0 / 60.0;
            if sends(&mut sender, time, 0.7, 0.0) {
                sent.push(time);
            }
        }
        let expected = [0.6, 0.8, 1.2, 2.2];
        assert_eq!(sent.len(), expected.len(), "{sent:?}");
        for (at, due) in sent.iter().zip(expected) {
            assert!((at - due).abs() < 1e-6, "{sent:?}");
        }
    }

    /// a transition time no `Duration` holds goes out as one that does, so another player's
    /// client can play it: the default for NaN, an infinite one or one too long to hold, a cut
    /// for a negative one; a long one goes out as it is
    #[test]
    fn a_scene_animations_unusable_transition_time_goes_out_usable() {
        for (asked, expected) in [
            (f32::NAN, 0.2),
            (-1.0, 0.0),
            (f32::NEG_INFINITY, 0.0),
            (f32::INFINITY, 0.2),
            (f32::MAX, 0.2),
            (30.0, 30.0),
            (0.4, 0.4),
        ] {
            let sent = sent_animation(SceneDrivenAnimationRequest {
                speed: 1.0,
                transition_seconds: asked,
                ..Default::default()
            });
            assert_eq!(sent.transition_seconds, Some(expected), "{asked}");
        }
    }

    /// a NaN or infinite speed goes out as 1, and a NaN or negative seek as the top, as this client
    /// plays them
    #[test]
    fn a_scene_animations_unusable_speed_and_seek_go_out_usable() {
        for (speed, seek, expected) in [
            (f32::NAN, None, (Some(1.0), None)),
            (f32::INFINITY, None, (Some(1.0), None)),
            (0.5, Some(f32::NAN), (Some(0.5), Some(0.0))),
            (0.5, Some(-1.0), (Some(0.5), Some(0.0))),
            (0.5, Some(0.25), (Some(0.5), Some(0.25))),
        ] {
            let sent = sent_animation(SceneDrivenAnimationRequest {
                speed,
                transition_seconds: 0.2,
                seek,
                ..Default::default()
            });
            assert_eq!(
                (sent.speed, sent.playback_time),
                expected,
                "speed {speed}, seek {seek:?}"
            );
        }
    }
}
