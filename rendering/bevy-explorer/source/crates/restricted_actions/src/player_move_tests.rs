//! `movePlayerTo` as the engine asks for it, the way the console's `/move_player_to` does: its
//! target is a world position and needs no permission.

use std::{f32::consts::PI, time::Duration};

use bevy::time::{TimePlugin, TimeUpdateStrategy};
use common::{
    rpc::RpcResultReceiver,
    structs::{AppConfig, PermissionUsed, PrimaryPlayerRes},
};
use scene_runner::{initialize_scene::ScenePointers, permissions::PermissionManager};
use tokio::sync::oneshot::error::TryRecvError;
use user_input::avatar_movement::FromConfig;

use super::*;

/// The length of a frame, in seconds.
const FRAME: f32 = 0.02;
const START: Vec3 = Vec3::new(8.0, 0.0, -8.0);
/// 10 m from [`START`] along +x.
const TARGET: Vec3 = Vec3::new(18.0, 0.0, -8.0);
/// From [`TARGET`], straight along -z.
const LOOK_AT: Vec3 = Vec3::new(18.0, 0.0, -30.0);

/// An app running this crate's two move systems in the plugin's order, with a player at
/// [`START`] facing +z. The movement step (`apply_movement`, in `user_input`) is not part of it,
/// so a velocity read here is the one the move left. Its frames last [`FRAME`], and the first,
/// which has no elapsed time, has run.
fn moves() -> (App, Entity) {
    let mut app = App::new();
    app.add_plugins(TimePlugin)
        .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f32(
            FRAME,
        )))
        .add_event::<RpcCallEvent>()
        .add_event::<PermissionUsed>()
        .add_event::<PlayerTeleported>()
        .init_resource::<PermissionManager>()
        .init_resource::<AppConfig>()
        .init_resource::<CurrentRealm>()
        .init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>()
        .init_resource::<EngineMovementControl>()
        .init_resource::<AvatarMovementInfo>()
        .add_systems(
            Update,
            (
                handle_player_move_requests,
                update_player_move.after(handle_player_move_requests),
            ),
        );
    let player = app
        .world_mut()
        .spawn((
            PrimaryUser::default(),
            Transform::from_translation(START).with_rotation(Quat::from_rotation_y(PI)),
            GlobalTransform::default(),
            AvatarDynamicState::default(),
            ActivePlayerComponent::<AvatarMovement>::from_config(&default()),
        ))
        .id();
    app.insert_resource(PrimaryPlayerRes(player));
    app.update();
    (app, player)
}

/// Ask for a move and run the frame that starts it.
fn request(
    app: &mut App,
    to: Vec3,
    looking_at: Option<Vec3>,
    duration: Option<f32>,
) -> RpcResultReceiver<bool> {
    let (response, answer) = RpcResultSender::channel();
    app.world_mut()
        .send_event(RpcCallEvent::engine(RpcCall::MovePlayer {
            to,
            looking_at,
            duration,
            camera_rotation: None,
            response: Some(response),
        }));
    app.update();
    answer
}

fn run(app: &mut App, frames: usize) {
    for _ in 0..frames {
        app.update();
    }
}

fn position(app: &App, player: Entity) -> Vec3 {
    app.world().get::<Transform>(player).unwrap().translation
}

fn facing(app: &App, player: Entity) -> Vec3 {
    app.world()
        .get::<Transform>(player)
        .unwrap()
        .forward()
        .as_vec3()
}

fn velocity(app: &App, player: Entity) -> Vec3 {
    app.world()
        .get::<AvatarDynamicState>(player)
        .unwrap()
        .velocity
}

fn physics_suppressed(app: &App) -> bool {
    !app.world()
        .resource::<EngineMovementControl>()
        .suppress_avatar_physics
        .is_empty()
}

fn moving(app: &App, player: Entity) -> bool {
    app.world().get::<ActivePlayerMove>(player).is_some()
}

#[track_caller]
fn assert_close(actual: Vec3, expected: Vec3) {
    assert!(
        actual.abs_diff_eq(expected, 1e-3),
        "{actual} is not {expected}"
    );
}

#[test]
fn a_timed_move_faces_its_travel_and_reports_its_velocity_mid_way() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, Some(LOOK_AT), Some(1.0));
    run(&mut app, 24);

    // 25 frames of a 50 frame move
    assert_close(position(&app, player), START.lerp(TARGET, 0.5));
    assert_close(facing(&app, player), Vec3::X);
    assert_close(velocity(&app, player), Vec3::new(10.0, 0.0, 0.0));
    assert!(physics_suppressed(&app));
    assert_eq!(answer.try_recv(), Err(TryRecvError::Empty));
}

#[test]
fn a_timed_move_turns_to_its_target_on_arrival() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, Some(LOOK_AT), Some(1.0));
    run(&mut app, 60);

    assert_eq!(position(&app, player), TARGET);
    assert_close(facing(&app, player), Vec3::NEG_Z);
    // the move takes its velocity away with it
    assert_eq!(velocity(&app, player), Vec3::ZERO);
    assert!(!physics_suppressed(&app));
    assert!(!moving(&app, player));
    assert_eq!(answer.try_recv(), Ok(true));
    // the facing is held against the controller's ticks sent before the arrival
    let control = app.world().resource::<EngineMovementControl>();
    assert!(control.accept_movement_after > 0.9);
    assert!(control.deliberate_penetration);
}

#[test]
fn a_timed_move_with_no_target_to_face_keeps_its_travel_facing() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, None, Some(1.0));
    run(&mut app, 60);

    assert_eq!(position(&app, player), TARGET);
    assert_close(facing(&app, player), Vec3::X);
    assert_eq!(answer.try_recv(), Ok(true));
}

#[test]
fn a_rise_adds_no_velocity_and_a_move_straight_up_keeps_the_facing() {
    let (mut app, player) = moves();
    let _answer = request(&mut app, TARGET + Vec3::Y * 5.0, None, Some(1.0));
    run(&mut app, 24);
    assert_close(
        position(&app, player),
        START.lerp(TARGET, 0.5) + Vec3::Y * 2.5,
    );
    assert_close(velocity(&app, player), Vec3::new(10.0, 0.0, 0.0));

    let (mut app, player) = moves();
    let _answer = request(&mut app, START + Vec3::Y * 5.0, None, Some(1.0));
    run(&mut app, 24);
    assert_close(position(&app, player), START + Vec3::Y * 2.5);
    assert_close(facing(&app, player), Vec3::Z);
    assert_eq!(velocity(&app, player), Vec3::ZERO);
}

#[test]
fn a_controller_velocity_cancels_a_timed_move_where_it_is() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, Some(LOOK_AT), Some(1.0));
    run(&mut app, 24);
    let reached = position(&app, player);

    app.world_mut()
        .get_mut::<ActivePlayerComponent<AvatarMovement>>(player)
        .unwrap()
        .component
        .velocity = Vec3::new(0.0, 0.0, 3.0);
    app.update();

    assert_eq!(answer.try_recv(), Ok(false));
    assert_eq!(position(&app, player), reached);
    // it never turns to the target it did not reach
    assert_close(facing(&app, player), Vec3::X);
    // the controller's own velocity is the movement step's to apply
    assert_eq!(velocity(&app, player), Vec3::ZERO);
    assert!(!physics_suppressed(&app));
    assert!(!moving(&app, player));
}

#[test]
fn a_second_move_replaces_a_timed_move_under_way() {
    let (mut app, player) = moves();
    let mut first = request(&mut app, TARGET, Some(LOOK_AT), Some(1.0));
    run(&mut app, 24);
    let reached = position(&app, player);

    let mut second = request(&mut app, reached + Vec3::Z * 10.0, None, Some(1.0));
    run(&mut app, 24);

    assert_eq!(first.try_recv(), Ok(false));
    assert_eq!(second.try_recv(), Err(TryRecvError::Empty));
    assert_close(position(&app, player), reached + Vec3::Z * 5.0);
    assert_close(facing(&app, player), Vec3::Z);
    assert_close(velocity(&app, player), Vec3::new(0.0, 0.0, 10.0));
    assert!(physics_suppressed(&app));
}

#[test]
fn an_untimed_move_replacing_a_timed_move_leaves_no_velocity() {
    let (mut app, player) = moves();
    let mut first = request(&mut app, TARGET, None, Some(1.0));
    run(&mut app, 24);
    assert_close(velocity(&app, player), Vec3::new(10.0, 0.0, 0.0));

    let mut second = request(&mut app, START, Some(LOOK_AT), None);

    assert_eq!(first.try_recv(), Ok(false));
    assert_eq!(second.try_recv(), Ok(true));
    assert_eq!(position(&app, player), START);
    assert_eq!(velocity(&app, player), Vec3::ZERO);
    assert!(!physics_suppressed(&app));
    assert!(!moving(&app, player));
}

#[test]
fn a_move_shorter_than_a_frame_arrives_reporting_no_velocity() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, Some(LOOK_AT), Some(FRAME / 4.0));

    assert_eq!(position(&app, player), TARGET);
    assert_close(facing(&app, player), Vec3::NEG_Z);
    assert_eq!(velocity(&app, player), Vec3::ZERO);
    assert!(!physics_suppressed(&app));
    assert_eq!(answer.try_recv(), Ok(true));
}

#[test]
fn an_untimed_move_turns_to_its_target_at_once() {
    let (mut app, player) = moves();
    let mut answer = request(&mut app, TARGET, Some(LOOK_AT), None);

    assert_eq!(position(&app, player), TARGET);
    assert_close(facing(&app, player), Vec3::NEG_Z);
    assert!(!physics_suppressed(&app));
    assert_eq!(answer.try_recv(), Ok(true));
}
