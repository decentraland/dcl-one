//! Movement and jump input against a scene's emote that waits to start (`SceneEmoteRequest`),
//! through the input modifier pick and `drop_scene_emote_on_input`, in their plugin order, and
//! the movement step's ground record. The player stands on the scene's parcel, near its border
//! with a neighbour's, and the movement scene drives them.

use std::time::Duration;

use avatar::animate::{SceneEmoteDropped, SceneEmoteRequest};
use bevy::time::{TimePlugin, TimeUpdateStrategy};
use common::{inputs::InputMap, structs::EmoteCommand};
use dcl_component::proto_components::sdk::components::{
    pb_input_modifier::{self, StandardInput},
    PbInputModifier,
};
use dcl_types::SceneId;
use input_manager::{CumulativeAxisData, InputPriorities};
use scene_runner::initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers};

use super::*;

const FORWARD: KeyCode = KeyCode::KeyW;
const JUMP: KeyCode = KeyCode::Space;
const FRAME: Duration = Duration::from_millis(20);

struct Harness {
    app: App,
    player: Entity,
    scene: Entity,
    neighbour: Entity,
}

impl Harness {
    /// The player on the ground on the scene's parcel (0, 0), 0.1 m from the neighbour's (1, 0),
    /// with the movement scene's last tick applied.
    fn new() -> Self {
        let mut app = App::new();
        app.add_plugins(TimePlugin)
            .insert_resource(TimeUpdateStrategy::ManualDuration(FRAME))
            .init_resource::<AppConfig>()
            .init_resource::<EngineMovementControl>()
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<InputMap>()
            .init_resource::<ButtonInput<KeyCode>>()
            .init_resource::<ButtonInput<MouseButton>>()
            .init_resource::<CumulativeAxisData>()
            .init_resource::<InputPriorities>()
            .add_systems(
                Update,
                (
                    ActivePlayerComponent::<InputModifier>::pick_by_priority,
                    drop_scene_emote_on_input,
                )
                    .chain(),
            )
            .add_systems(PostUpdate, record_ground_steps);
        let player = spawn_player(&mut app, 0.0);
        let scene = spawn_scene(&mut app, "scene", IVec2::ZERO);
        let neighbour = spawn_scene(&mut app, "neighbour", IVec2::X);
        let mut harness = Self {
            app,
            player,
            scene,
            neighbour,
        };
        harness.update();
        harness
    }

    /// A frame: a key pressed before it is new in it only.
    fn update(&mut self) {
        self.app.update();
        self.app
            .world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .clear();
    }

    /// A frame `duration` after the previous one.
    fn update_after(&mut self, duration: Duration) {
        self.app
            .insert_resource(TimeUpdateStrategy::ManualDuration(duration));
        self.update();
        self.app
            .insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
    }

    /// A scene's full-body emote for the player, as the trigger leaves it.
    fn scene_emote(&mut self) {
        let command = EmoteCommand {
            urn: "wave".to_owned(),
            ..default()
        };
        self.app
            .world_mut()
            .entity_mut(self.player)
            .insert((command.clone(), SceneEmoteRequest { command }));
    }

    fn dropped(&self) -> bool {
        self.app
            .world()
            .entity(self.player)
            .contains::<SceneEmoteDropped>()
    }

    fn press(&mut self, key: KeyCode) {
        self.app
            .world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(key);
    }

    /// Off the ground: by a jump, or by walking off a ledge.
    fn airborne(&mut self, airborne: bool, jumped: bool) {
        let mut dynamics = self
            .app
            .world_mut()
            .get_mut::<AvatarDynamicState>(self.player)
            .unwrap();
        dynamics.ground_height = if airborne { 2.0 } else { 0.0 };
        dynamics.jump_time = if jumped { 1.0 } else { -1.0 };
    }

    /// The input modifier `scene` sets on the player.
    fn input_modifier(&mut self, scene: Entity, standard: StandardInput) {
        self.app.world_mut().spawn((
            SceneEntity {
                root: scene,
                scene_id: SceneId::DUMMY,
                id: SceneEntityId::PLAYER,
            },
            InputModifier(Some(PbInputModifier {
                mode: Some(pb_input_modifier::Mode::Standard(standard)),
            })),
        ));
    }
}

/// The player, the movement scene's last tick applied, `ground_height` above the ground.
fn spawn_player(app: &mut App, ground_height: f32) -> Entity {
    let mut movement = ActivePlayerComponent::<AvatarMovement>::from_config(&default());
    movement.initiated_at = 1.0;
    let player = app
        .world_mut()
        .spawn((
            PrimaryUser::default(),
            GlobalTransform::from_xyz(15.9, 0.0, -8.0),
            AvatarDynamicState {
                ground_height,
                jump_time: -1.0,
                ..default()
            },
            movement,
        ))
        .id();
    app.insert_resource(PrimaryPlayerRes(player));
    player
}

/// Stands in for the movement step's record of the ground (`apply_movement`).
fn record_ground_steps(mut player: Query<&mut AvatarDynamicState>, time: Res<Time>) {
    for mut dynamics in &mut player {
        record_grounded(&mut dynamics, time.elapsed_secs_f64());
    }
}

fn spawn_scene(app: &mut App, hash: &str, parcel: IVec2) -> Entity {
    let scene = app.world_mut().spawn_empty().id();
    let context = RendererSceneContext::new(
        SceneId::DUMMY,
        hash.to_owned(),
        "storage_root".to_owned(),
        false,
        0,
        "title".to_owned(),
        parcel,
        HashSet::from_iter([parcel]),
        vec![],
        Default::default(),
        vec![],
        scene,
        0.0,
        false,
        "sdk_version",
        false,
        false,
    );
    app.world_mut().entity_mut(scene).insert(context);
    app.world_mut()
        .resource_mut::<LiveScenes>()
        .scenes
        .insert(hash.to_owned(), scene);
    app.world_mut().resource_mut::<ScenePointers>().insert(
        parcel,
        PointerResult::Exists {
            hash: hash.to_owned(),
            urn: None,
        },
    );
    scene
}

#[test]
fn movement_input_drops_a_waiting_scene_emote() {
    let mut harness = Harness::new();
    harness.scene_emote();
    harness.update();
    assert!(!harness.dropped());

    harness.press(FORWARD);
    harness.update();

    assert!(harness.dropped());
}

/// The movement scene obeys the input modifier with no locomotion permission asked or granted.
#[test]
fn input_keeps_a_scene_emote_while_the_input_modifier_disables_all() {
    let mut harness = Harness::new();
    harness.input_modifier(
        harness.scene,
        StandardInput {
            disable_all: Some(true),
            ..default()
        },
    );
    harness.update();
    harness.scene_emote();
    harness.press(FORWARD);
    harness.press(JUMP);
    harness.update();

    assert!(!harness.dropped());
}

/// A scene that disables movement and asks for an emote in one tick keeps it on that tick.
#[test]
fn an_input_modifier_set_with_the_emote_keeps_it() {
    let mut harness = Harness::new();
    harness.press(FORWARD);
    harness.update();
    harness.input_modifier(
        harness.scene,
        StandardInput {
            disable_all: Some(true),
            ..default()
        },
    );
    harness.scene_emote();
    harness.update();

    assert!(!harness.dropped());
}

/// The movement scene reads the input modifier of the scene the player stands in, not of a
/// neighbour within reach of their collider.
#[test]
fn a_neighbours_input_modifier_does_not_keep_a_scene_emote() {
    let mut harness = Harness::new();
    harness.input_modifier(
        harness.neighbour,
        StandardInput {
            disable_all: Some(true),
            ..default()
        },
    );
    harness.update();
    harness.scene_emote();
    harness.press(FORWARD);
    harness.update();

    assert!(harness.dropped());
}

/// While the engine moves the player itself (`movePlayerTo`), input moves nothing.
#[test]
fn input_keeps_a_scene_emote_while_the_engine_suppresses_scene_movement() {
    let mut harness = Harness::new();
    harness
        .app
        .world_mut()
        .resource_mut::<EngineMovementControl>()
        .suppress_avatar_physics
        .insert("move_player_to");
    harness.scene_emote();
    harness.press(FORWARD);
    harness.press(JUMP);
    harness.update();
    assert!(!harness.dropped());

    harness
        .app
        .world_mut()
        .resource_mut::<EngineMovementControl>()
        .suppress_avatar_physics
        .clear();
    harness.update();
    assert!(harness.dropped());
}

#[test]
fn movement_drops_a_scene_emote_while_any_gait_is_free() {
    for (walk, jog, run, drops) in [
        (true, false, true, true),
        (false, true, true, true),
        (true, true, false, true),
        (true, true, true, false),
    ] {
        let mut harness = Harness::new();
        harness.input_modifier(
            harness.scene,
            StandardInput {
                disable_walk: Some(walk),
                disable_jog: Some(jog),
                disable_run: Some(run),
                ..default()
            },
        );
        harness.update();
        harness.scene_emote();
        harness.press(FORWARD);
        harness.update();
        assert_eq!(harness.dropped(), drops, "walk {walk} jog {jog} run {run}");
    }
}

#[test]
fn a_held_jump_on_the_ground_drops_a_scene_emote_unless_jumps_are_disabled() {
    for disabled in [false, true] {
        let mut harness = Harness::new();
        harness.input_modifier(
            harness.scene,
            StandardInput {
                disable_jump: Some(disabled),
                ..default()
            },
        );
        harness.press(JUMP);
        harness.update();
        harness.scene_emote();
        harness.update();
        assert_eq!(harness.dropped(), !disabled);
    }
}

/// In the air the movement scene air-jumps or glides on a new press only: a jump held from the
/// take-off moves nothing until the landing, where a held jump counts again.
#[test]
fn a_jump_held_from_the_take_off_drops_a_scene_emote_on_the_landing() {
    let mut harness = Harness::new();
    harness.press(JUMP);
    harness.update();
    harness.airborne(true, true);
    harness.update();
    harness.scene_emote();
    harness.update();
    harness.update();
    assert!(!harness.dropped());

    harness.airborne(false, false);
    harness.update();
    assert!(harness.dropped());
}

/// A press in the air drops the emote while an air jump or the glide is free.
#[test]
fn a_jump_press_in_the_air_drops_a_scene_emote_while_an_air_jump_or_the_glide_is_free() {
    for (double_jump, gliding, drops) in [
        (false, false, true),
        (true, false, true),
        (false, true, true),
        (true, true, false),
    ] {
        let mut harness = Harness::new();
        harness.input_modifier(
            harness.scene,
            StandardInput {
                // ground jumps disabled: in the air the press is an air jump or a glide
                disable_jump: Some(true),
                disable_double_jump: Some(double_jump),
                disable_gliding: Some(gliding),
                ..default()
            },
        );
        harness.airborne(true, true);
        harness.update();
        harness.scene_emote();
        harness.update();
        harness.press(JUMP);
        harness.update();
        assert_eq!(
            harness.dropped(),
            drops,
            "double jump {double_jump} gliding {gliding}"
        );
    }
}

/// Just off a ledge a press is a ground jump in the movement scene, so with ground jumps disabled
/// it does nothing; past the coyote window it is an air jump.
#[test]
fn a_press_just_off_a_ledge_keeps_a_scene_emote_while_ground_jumps_are_disabled() {
    for (off_the_ground, drops) in [(139, false), (141, true)] {
        let mut harness = Harness::new();
        harness.input_modifier(
            harness.scene,
            StandardInput {
                disable_jump: Some(true),
                ..default()
            },
        );
        harness.update();
        harness.scene_emote();
        harness.update();
        harness.airborne(true, false);
        harness.press(JUMP);
        harness.update_after(Duration::from_millis(off_the_ground));
        assert_eq!(
            harness.dropped(),
            drops,
            "{off_the_ground} ms off the ground"
        );
    }
}

/// The coyote window runs from the player's own last step on the ground: a new player entity in
/// the air has none, so its press is an air jump.
#[test]
fn a_new_player_in_the_air_has_no_coyote_window() {
    let mut harness = Harness::new();
    harness.input_modifier(
        harness.scene,
        StandardInput {
            disable_jump: Some(true),
            ..default()
        },
    );
    harness.update();
    let previous = harness.player;
    harness.app.world_mut().despawn(previous);
    harness.player = spawn_player(&mut harness.app, 2.0);
    // the input modifier pick takes the new player in two frames
    harness.update();
    harness.update();
    harness.scene_emote();
    harness.press(JUMP);
    harness.update();

    assert!(harness.dropped());
}
