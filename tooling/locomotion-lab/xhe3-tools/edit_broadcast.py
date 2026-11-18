"""Edit broadcast_position.rs: rfc4 animation fields from the movement model's state."""
import sys

path = sys.argv[1]
s = open(path, encoding='utf-8').read()


def rep(old, new):
    global s
    assert s.count(old) == 1, old[:100]
    s = s.replace(old, new)


rep('''use common::structs::{
    AvatarDynamicState, HeadSync, MoveKind, PointAtSync, PrimaryUser, SceneDrivenAnim,
};
use dcl_component::{
    proto_components::kernel::comms::rfc4,
    transform_and_parent::{DclQuat, DclTranslation},
};''', '''use common::{
    locomotion::{self, GaitSpeeds, SceneLocomotion},
    structs::{AvatarDynamicState, HeadSync, MoveKind, PointAtSync, PrimaryUser, SceneDrivenAnim},
};
use dcl_component::{
    proto_components::{
        kernel::comms::rfc4,
        sdk::components::{GlideState, LocomotionState},
    },
    transform_and_parent::{DclQuat, DclTranslation},
};''')

rep('''    // order datagrams and drop reordered/duplicate ones. Carries no timing.
    sequence: u32,
}
''', '''    // order datagrams and drop reordered/duplicate ones. Carries no timing.
    sequence: u32,
    // The movement model's state last broadcast: a change (a jump, the glider, a stun) breaks the
    // keepalive like an anim change.
    locomotion: Option<LocomotionState>,
}

/// The animation fields of an rfc4 `Movement`.
#[derive(Debug, Clone, PartialEq)]
struct WireAnimation {
    movement_blend_value: f32,
    slide_blend_value: f32,
    is_grounded: bool,
    is_jumping: bool,
    is_long_jump: bool,
    is_falling: bool,
    is_long_fall: bool,
    is_stunned: bool,
    jump_count: i32,
    glide_state: i32,
}

impl WireAnimation {
    /// From the movement model's state: the movement blend 0-3 from the gait and horizontal speed,
    /// the slide blend's target, the model's jump count, glide phase, ground and stun, and the
    /// falls from the vertical velocity. `is_jumping` (deprecated) marks a jump in the air not yet
    /// falling; `is_long_jump` no client reads, so it stays off.
    fn from_locomotion(state: &LocomotionState, velocity: Vec3, speeds: GaitSpeeds) -> Self {
        let falling = locomotion::is_falling(state, velocity.y);
        Self {
            movement_blend_value: locomotion::movement_blend(
                state.gait(),
                velocity.xz().length(),
                speeds,
            ),
            slide_blend_value: if state.sliding { 1.0 } else { 0.0 },
            is_grounded: state.grounded,
            is_jumping: !state.grounded && state.jump_count > 0 && !falling,
            is_long_jump: false,
            is_falling: falling,
            is_long_fall: locomotion::is_long_falling(state, velocity.y),
            is_stunned: state.stunned,
            jump_count: state.jump_count as i32,
            glide_state: match state.glide_state() {
                GlideState::GsClosed => rfc4::movement::GlideState::PropClosed,
                GlideState::GsOpening => rfc4::movement::GlideState::OpeningProp,
                GlideState::GsGliding => rfc4::movement::GlideState::Gliding,
                GlideState::GsClosing => rfc4::movement::GlideState::ClosingProp,
            } as i32,
        }
    }

    /// Without a model state: the flags from the engine's move kind and ground height, the movement
    /// blend as the squared speed, and `jump_count` / `glide_state` guessed from the scene
    /// animation's file name. The movement scene uses glb filenames containing "double"
    /// (DoubleJump_Base2.glb) or "glide" (glide.glb); a lowercase substring match keeps this
    /// resilient to small naming variations. A glide is only reachable after the air-jump slot has
    /// been consumed, so jump_count is also 2 during a glide.
    fn inferred(temporal: &Temporal, velocity: Vec3, anim_src: Option<&str>) -> Self {
        let anim_src = anim_src.map(str::to_lowercase);
        let is_double_jump = anim_src.as_deref().is_some_and(|s| s.contains("double"));
        let is_glide = anim_src.as_deref().is_some_and(|s| s.contains("glide"));
        Self {
            movement_blend_value: velocity.length_squared(),
            slide_blend_value: 0.0,
            is_grounded: temporal.grounded(),
            is_jumping: temporal.jump(),
            is_long_jump: temporal.long_jump(),
            is_falling: temporal.falling(),
            is_long_fall: temporal.long_falling(),
            is_stunned: temporal.stunned(),
            jump_count: if is_double_jump || is_glide { 2 } else { 0 },
            glide_state: if is_glide {
                rfc4::movement::GlideState::Gliding
            } else {
                rfc4::movement::GlideState::PropClosed
            } as i32,
        }
    }
}
''')

rep('''            &AvatarDynamicState,
            Option<&SceneDrivenAnim>,
            Option<&HeadSync>,''', '''            &AvatarDynamicState,
            &PrimaryUser,
            Option<&SceneDrivenAnim>,
            Option<&SceneLocomotion>,
            Option<&HeadSync>,''')

rep('''    let Ok((player, dynamics, scene_anim, head_sync, point_at)) = player.single() else {
        return;
    };''', '''    let Ok((player, dynamics, user, scene_anim, scene_locomotion, head_sync, point_at)) =
        player.single()
    else {
        return;
    };
    let locomotion_state = scene_locomotion.and_then(|l| l.0.as_ref());''')

rep('''    let anim_changed = current_hashes != last_anim.hashes;
''', '''    let anim_changed = current_hashes != last_anim.hashes;
    let locomotion_changed = locomotion_state != last_anim.locomotion.as_ref();
''')

rep('''        && !anim_changed
        && !head_changed''', '''        && !anim_changed
        && !locomotion_changed
        && !head_changed''')

rep('''    // For cross-client compatibility with the Unity / web clients, infer a jump_count /
    // glide_state from the active scene-driven animation's src. The movement-scene uses
    // glb filenames containing "double" (DoubleJump_Base2.glb) or "glide" (glide.glb);
    // lowercase substring match keeps this resilient to small naming variations. A glide
    // is only reachable after the air-jump slot has been consumed, so jump_count is also
    // 2 during a glide — matching what Unity's state machine expects.
    let anim_src_lower = active_anim.map(|a| a.src.to_lowercase());
    let is_double_jump = anim_src_lower
        .as_deref()
        .is_some_and(|s| s.contains("double"));
    let is_glide = anim_src_lower
        .as_deref()
        .is_some_and(|s| s.contains("glide"));
    let jump_count = if is_double_jump || is_glide { 2 } else { 0 };
    let glide_state = if is_glide {
        rfc4::movement::GlideState::Gliding as i32
    } else {
        rfc4::movement::GlideState::PropClosed as i32
    };
''', '''    // The animation state other clients read: from the movement model's state when the scene
    // publishes one, otherwise inferred.
    let wire = match locomotion_state {
        Some(state) => {
            // Full gait speeds as the receiving clients' blend expects them: the user's defaults,
            // not a scene's modifiers.
            WireAnimation::from_locomotion(state, dynamics.velocity, GaitSpeeds::of(user))
        }
        None => WireAnimation::inferred(
            &movement_compressed.temporal,
            dynamics.velocity,
            active_anim.map(|a| a.src.as_str()),
        ),
    };
    last_anim.locomotion = locomotion_state.cloned();
''')

rep('''        movement_blend_value: dynamics.velocity.length_squared(),
        slide_blend_value: 0.0,
        is_grounded: movement_compressed.temporal.grounded(),
        is_jumping: movement_compressed.temporal.jump(),
        is_long_jump: movement_compressed.temporal.long_jump(),
        is_long_fall: movement_compressed.temporal.long_falling(),
        is_falling: movement_compressed.temporal.falling(),
        is_stunned: movement_compressed.temporal.stunned(),
        is_emoting: dynamics.move_kind == MoveKind::Emote,''', '''        movement_blend_value: wire.movement_blend_value,
        slide_blend_value: wire.slide_blend_value,
        is_grounded: wire.is_grounded,
        is_jumping: wire.is_jumping,
        is_long_jump: wire.is_long_jump,
        is_long_fall: wire.is_long_fall,
        is_falling: wire.is_falling,
        is_stunned: wire.is_stunned,
        is_emoting: dynamics.move_kind == MoveKind::Emote,''')

rep('''        jump_count,
        glide_state,
        head_ik_yaw_enabled''', '''        jump_count: wire.jump_count,
        glide_state: wire.glide_state,
        head_ik_yaw_enabled''')

open(path, 'w', encoding='utf-8', newline='\n').write(s)
