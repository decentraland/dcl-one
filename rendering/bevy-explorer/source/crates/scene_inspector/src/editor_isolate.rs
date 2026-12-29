//! `/editor_isolate <entity> [timeout_ms]`: the main camera shows one entity of the inspected
//! scene and what hangs from it, alone on a plain colour, in its own place. `/editor_isolate off`
//! shows the world again.
//!
//! The entity is marked `Isolated`, and the mark spreads over its descendants, those that arrive
//! later included. A marked entity in a layer of the main camera gains `ISOLATED_RENDERLAYER`
//! beside the layers it has, and its meshes are drawn whole outside the scene's bounds. A marked
//! lamp has that layer only, or what is out of view would still cast shadows in its light. The main
//! camera then draws that layer only, and what is not in it is not heard either, by any camera
//! (`IsolatedView::hides`). So everything else goes with one rule: the scene, the landscape, the
//! sky, avatars, lamps and sounds. What the main camera did not draw before stays out, such as a
//! part in a camera layer of its scene. The system scene and the editor's own meshes are marked too.
//! The light is a fixed one (`IsolatedView`). The pointer passes through what is not shown, and so
//! do raycasts of the system scene while a scene is pinned (`/set_scene`).
//! Nothing in the scene's data changes, and `off` takes away what the mark added.
//!
//! A light is applied the frame after it is made (`SceneGlobalLight`), so the command only asks:
//! the view changes on the frame that has its light.
//!
//! The answer comes once every model under the entity is loaded or has failed and that frame has
//! been presented, or after `timeout_ms` (10 s unless given, 30 s at most). It is JSON:
//! `{"models":3,"failed":1,"loading":0}`, `loading` above 0 only after the timeout. `off` answers
//! once the world has been presented, or at once when nothing is shown alone. A refused command
//! changes nothing. If the entity goes, as when its scene reloads, the view stays plain until the
//! next command.
//!
//! Registered for preview and editor runs only.

use std::sync::Arc;

use bevy::{
    app::{HierarchyPropagatePlugin, Propagate, PropagateSet},
    ecs::system::SystemParam,
    platform::collections::HashSet,
    prelude::*,
    render::{mesh::MeshTag, view::RenderLayers},
};
use bevy_console::ConsoleCommand;
use common::{
    sets::SceneSets,
    structs::{IsolatedView, PrimaryCamera, SceneGlobalLight, ISOLATED_RENDERLAYER},
};
use console::{DoAddConsoleCommand, PendingConsoleResponses};
use scene_material::{SceneBoundMesh, SCENE_MATERIAL_NO_BOUNDS_MESH_TAG};
use scene_runner::{
    initialize_scene::SuperUserScene,
    renderer_context::RendererSceneContext,
    update_scene::raycast_result::SuperUserRaycastScene,
    update_world::{
        gltf_container::{GltfAssetFailed, GltfDefinition, GltfProcessed},
        lights::{manage_shadow_casters, LightEntity},
    },
    util::settle::PRESENT_FRAMES,
    SceneEntity,
};
use serde_json::json;

use crate::{
    active_scene::SceneResolver,
    editor_instances::InstanceSet,
    editor_mesh::EditorMeshRoot,
    model_ready::{model_state, ModelState},
    read_commands::parse_entity_id,
    waits::Waits,
};

/// Behind the entity.
const BACKGROUND: Color = Color::srgb(0.125, 0.125, 0.15);
/// The answer to `off`.
const OFF: &str = "off";

pub(crate) struct EditorIsolatePlugin;

impl Plugin for EditorIsolatePlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<Isolation>()
            .init_resource::<Waits<IsolateWait>>()
            .add_plugins(HierarchyPropagatePlugin::<Isolated>::default())
            .add_preview_console_command::<EditorIsolateCommand, _>(editor_isolate_cmd);

        // on the frame that turns the view off too, which takes the marks away
        let in_use = |view: Res<IsolatedView>| view.shown || view.is_changed();
        app.configure_sets(
            Update,
            PropagateSet::<Isolated>::default()
                .in_set(SceneSets::RestrictedActions)
                .run_if(in_use),
        )
        .add_systems(
            Update,
            // the light is made in `PostLoop`: the one read here is applied on this frame
            change_view
                .in_set(SceneSets::Init)
                .run_if(|isolation: Res<Isolation>| isolation.asked.is_some()),
        )
        .add_systems(
            Update,
            (
                mark_editor_roots.before(PropagateSet::<Isolated>::default()),
                (show_marked, hide_unmarked, filter_raycasts)
                    .chain()
                    .after(PropagateSet::<Isolated>::default())
                    .after(PropagateSet::<RenderLayers>::default())
                    .before(manage_shadow_casters),
            )
                .in_set(SceneSets::RestrictedActions)
                .run_if(in_use),
        )
        .add_systems(
            Last,
            answer_isolate_waits.run_if(|waits: Res<Waits<IsolateWait>>| !waits.is_empty()),
        );
    }
}

/// Show one entity of the scene alone, or the world again
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/editor_isolate")]
struct EditorIsolateCommand {
    /// Entity id, or off
    entity: String,
    /// How long to wait for its models, in milliseconds
    timeout_ms: Option<u64>,
}

/// Shown while the view is isolated: the entity, the system scene, the editor's own meshes and
/// all their descendants.
#[derive(Component, Clone, PartialEq)]
struct Isolated;

/// The layers a lamp in view had before.
#[derive(Component, Debug, PartialEq)]
struct LampLayers(RenderLayers);

/// What is shown alone, and what the main camera had before.
#[derive(Resource, Default)]
struct Isolation {
    /// what the last command asked for, until the view changes to it: an entity, or the world
    asked: Option<Option<Shown>>,
    shown: Option<Shown>,
    camera: Option<CameraBefore>,
    /// counts the commands, so an answer still waited for ends when another one follows
    round: u32,
}

struct Shown {
    scene: Entity,
    root: Entity,
}

struct CameraBefore {
    layers: RenderLayers,
    clear_color: ClearColorConfig,
}

#[derive(SystemParam)]
struct MainCamera<'w, 's> {
    camera: Query<'w, 's, (&'static mut Camera, &'static mut RenderLayers), With<PrimaryCamera>>,
}

impl MainCamera<'_, '_> {
    fn isolate(&mut self) -> Option<CameraBefore> {
        let (mut camera, mut layers) = self.camera.single_mut().ok()?;
        let clear_color = std::mem::replace(
            &mut camera.clear_color,
            ClearColorConfig::Custom(BACKGROUND),
        );
        Some(CameraBefore {
            layers: std::mem::replace(&mut *layers, ISOLATED_RENDERLAYER.clone()),
            clear_color,
        })
    }

    fn restore(&mut self, before: CameraBefore) {
        let Ok((mut camera, mut layers)) = self.camera.single_mut() else {
            return;
        };
        *layers = before.layers;
        camera.clear_color = before.clear_color;
    }
}

fn editor_isolate_cmd(
    mut input: ConsoleCommand<EditorIsolateCommand>,
    resolver: SceneResolver,
    time: Res<Time<Real>>,
    mut view: ResMut<IsolatedView>,
    mut isolation: ResMut<Isolation>,
    mut waits: ResMut<Waits<IsolateWait>>,
    mut pending: ResMut<PendingConsoleResponses>,
) {
    while let Some(Ok(cmd)) = input.take() {
        let mut round = isolation.round + 1;
        let shown = if cmd.entity == OFF {
            if !view.asked {
                if !view.shown && waits.is_empty() {
                    input.reply_ok(OFF);
                    continue;
                }
                // the world is on its way: this one waits for it beside the command that asked
                round = isolation.round;
            }
            None
        } else {
            let shown = parse_entity_id(&cmd.entity).and_then(|id| {
                let (scene, context) = resolver.resolve()?;
                let root = context
                    .bevy_entity(id)
                    .ok_or_else(|| format!("the scene has no entity {}", cmd.entity))?;
                Ok(Shown { scene, root })
            });
            match shown {
                Ok(shown) => Some(shown),
                Err(e) => {
                    input.reply_failed(e);
                    continue;
                }
            }
        };

        let waiting = waits.push(
            IsolateWait {
                root: shown.as_ref().map(|shown| shown.root),
                round,
            },
            cmd.timeout_ms,
            time.elapsed_secs_f64(),
            &mut pending,
            input.take_responder(),
        );
        if !waiting || round == isolation.round {
            continue;
        }
        isolation.round = round;
        view.asked = shown.is_some();
        isolation.asked = Some(shown);
    }
}

/// Changes the view to what was asked for, on the frame the light made for it is applied.
fn change_view(
    mut commands: Commands,
    light: Res<SceneGlobalLight>,
    roots: Query<Entity, With<Propagate<Isolated>>>,
    mut view: ResMut<IsolatedView>,
    mut isolation: ResMut<Isolation>,
    mut camera: MainCamera,
) {
    if light.isolated != view.asked {
        return;
    }
    let Some(asked) = isolation.asked.take() else {
        return;
    };
    let before = std::mem::replace(&mut isolation.shown, asked);
    if let Some(shown) = &isolation.shown {
        if let Some(before) = before.filter(|before| before.root != shown.root) {
            commands
                .entity(before.root)
                .try_remove::<Propagate<Isolated>>();
        }
        commands.entity(shown.root).try_insert(Propagate(Isolated));
        if isolation.camera.is_none() {
            isolation.camera = camera.isolate();
        }
    } else {
        for root in &roots {
            commands.entity(root).try_remove::<Propagate<Isolated>>();
        }
        if let Some(before) = isolation.camera.take() {
            camera.restore(before);
        }
    }
    view.shown = view.asked;
}

type EditorRoot = Or<(
    With<SuperUserScene>,
    With<EditorMeshRoot>,
    With<InstanceSet>,
)>;

/// The system scene's grid and handles and the editor's own meshes stay in view.
fn mark_editor_roots(
    mut commands: Commands,
    view: Res<IsolatedView>,
    roots: Query<Entity, (EditorRoot, Without<Propagate<Isolated>>)>,
) {
    if view.shown {
        for root in &roots {
            commands.entity(root).try_insert(Propagate(Isolated));
        }
    }
}

/// `layers` without the one of an isolated view.
fn own_layers(layers: &RenderLayers) -> RenderLayers {
    ISOLATED_RENDERLAYER
        .iter()
        .fold(layers.clone(), |own, layer| own.without(layer))
}

/// Adds the layer to what is marked and in the main camera's layers, and the mesh tag, again
/// whenever another system wrote them. A lamp keeps no other layer: it takes shadows from every
/// mesh it shares one with. A camera's layers are what it draws, not where it is: a texture camera
/// under a marked entity keeps its own.
fn show_marked(
    mut commands: Commands,
    isolation: Res<Isolation>,
    layers: Query<
        (Entity, Option<&RenderLayers>),
        (
            With<Isolated>,
            Without<Camera>,
            // a glTF's node becomes a lamp after it is marked
            Or<(Added<Isolated>, Changed<RenderLayers>, Added<LightEntity>)>,
        ),
    >,
    lamps: Query<(), With<LightEntity>>,
    mut removed_layers: RemovedComponents<RenderLayers>,
    marked: Query<(), (With<Isolated>, Without<Camera>, Without<RenderLayers>)>,
    mut meshes: Query<
        (&mut MeshTag, &mut Mesh3d),
        (
            With<Isolated>,
            With<SceneBoundMesh>,
            Or<(Added<Isolated>, Changed<MeshTag>)>,
        ),
    >,
) {
    let camera = isolation.camera.as_ref();
    let camera_layers = camera.map(|c| c.layers.clone()).unwrap_or_default();
    let mut show = |entity: Entity, layers: RenderLayers| {
        let own = own_layers(&layers);
        let seen = own.intersects(&camera_layers);
        if lamps.contains(entity) {
            if seen {
                commands
                    .entity(entity)
                    .try_insert((ISOLATED_RENDERLAYER, LampLayers(own)));
            } else if !layers.intersects(&ISOLATED_RENDERLAYER) {
                commands.entity(entity).try_remove::<LampLayers>();
            }
        } else if seen && !layers.intersects(&ISOLATED_RENDERLAYER) {
            commands
                .entity(entity)
                .try_insert(layers.union(&ISOLATED_RENDERLAYER));
        }
    };
    for (entity, layers) in &layers {
        show(entity, layers.cloned().unwrap_or_default());
    }
    for entity in removed_layers.read().filter(|e| marked.contains(*e)) {
        show(entity, RenderLayers::default());
    }
    for (mut tag, mut mesh) in &mut meshes {
        if tag.0 & SCENE_MATERIAL_NO_BOUNDS_MESH_TAG == 0 {
            tag.0 |= SCENE_MATERIAL_NO_BOUNDS_MESH_TAG;
            // bevy's mesh extraction doesn't watch MeshTag (0.16); Mesh3d is on its list
            mesh.set_changed();
        }
    }
}

/// Takes from an entity that lost its mark what `show_marked` added. A lamp gets back the layers it
/// had, unless it has new ones already, from the parent it was moved to.
fn hide_unmarked(
    mut commands: Commands,
    mut unmarked: RemovedComponents<Isolated>,
    layers: Query<(Option<&RenderLayers>, Option<&LampLayers>), Without<Isolated>>,
    mut meshes: Query<(&mut MeshTag, &mut Mesh3d), (With<SceneBoundMesh>, Without<Isolated>)>,
) {
    for entity in unmarked.read() {
        if let Ok((layers, lamp)) = layers.get(entity) {
            let mut entity = commands.entity(entity);
            if let Some(layers) = layers {
                let before = lamp
                    .filter(|_| *layers == ISOLATED_RENDERLAYER)
                    .map_or_else(|| own_layers(layers), |lamp| lamp.0.clone());
                entity.try_insert(before);
            }
            entity.try_remove::<LampLayers>();
        }
        if let Ok((mut tag, mut mesh)) = meshes.get_mut(entity) {
            tag.0 &= !SCENE_MATERIAL_NO_BOUNDS_MESH_TAG;
            mesh.set_changed();
        }
    }
}

/// Tells the pointer and the system scene's raycasts which entities are in view: those that
/// `show_marked` gave the layer.
fn filter_raycasts(
    view: Res<IsolatedView>,
    isolation: Res<Isolation>,
    changed: Query<(), (With<Isolated>, Changed<RenderLayers>)>,
    mut removed: RemovedComponents<Isolated>,
    marked: Query<(&SceneEntity, &RenderLayers), With<Isolated>>,
    mut target: ResMut<SuperUserRaycastScene>,
) {
    let changed = !changed.is_empty() || removed.read().count() > 0 || isolation.is_changed();
    if !view.shown {
        target.only = None;
    } else if changed {
        target.only = isolation.shown.as_ref().map(|Shown { scene, .. }| {
            let entities: HashSet<_> = marked
                .iter()
                .filter(|(entity, layers)| entity.root == *scene && !view.hides(Some(layers)))
                .map(|(entity, _)| entity.id)
                .collect();
            (*scene, Arc::new(entities))
        });
    }
}

struct IsolateWait {
    /// what is to be shown alone, or none for the world
    root: Option<Entity>,
    round: u32,
}

/// How far the models in view are.
#[derive(Default, Debug, PartialEq, Clone, Copy)]
struct Models {
    all: usize,
    failed: usize,
    loading: usize,
}

impl Models {
    fn add(&mut self, model: ModelState) {
        self.all += 1;
        match model {
            ModelState::Loading => self.loading += 1,
            ModelState::Failed => self.failed += 1,
            ModelState::Shown => {}
        }
    }
}

fn answer_isolate_waits(
    mut waits: ResMut<Waits<IsolateWait>>,
    time: Res<Time<Real>>,
    isolation: Res<Isolation>,
    roots: Query<(), With<Isolated>>,
    scenes: Query<(), With<RendererSceneContext>>,
    models: Query<
        (
            &SceneEntity,
            Ref<GltfDefinition>,
            Has<GltfProcessed>,
            Has<GltfAssetFailed>,
        ),
        With<Isolated>,
    >,
    mut ready_frames: Local<(u32, u32)>,
) {
    // nothing to say of the view before it has changed
    if isolation.asked.is_some() {
        return;
    }
    let scene = isolation
        .shown
        .as_ref()
        .map(|shown| shown.scene)
        .filter(|scene| scenes.contains(*scene));
    let mut count = Models::default();
    for (entity, definition, processed, failed) in &models {
        if Some(entity.root) == scene {
            count.add(model_state(definition.is_changed(), processed, failed));
        }
    }

    // the frames in a row with nothing left to load, for this command
    if ready_frames.0 != isolation.round {
        *ready_frames = (isolation.round, 0);
    }
    if count.loading > 0 {
        ready_frames.1 = 0;
    } else {
        ready_frames.1 += 1;
    }
    let ready = ready_frames.1 > PRESENT_FRAMES;

    let counts = || {
        Ok(json!({
            "models": count.all,
            "failed": count.failed,
            "loading": count.loading,
        })
        .to_string())
    };
    waits.answer(
        time.elapsed_secs_f64(),
        |wait| {
            if wait.round != isolation.round {
                return Some(Err("another /editor_isolate followed".into()));
            }
            let Some(root) = wait.root else {
                return ready.then(|| Ok(OFF.into()));
            };
            if scene.is_none() || !roots.contains(root) {
                return Some(Err("the entity is gone".into()));
            }
            ready.then(counts)
        },
        |wait| match wait.root {
            Some(_) => counts(),
            None => Err("the world is not shown in time".into()),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::ecs::system::SystemState;
    use bevy_console::{ConsoleCommandEntered, PrintConsoleLine};
    use common::{
        structs::{AppConfig, AudioEmitter, PrimaryCameraRes, PrimaryUser},
        util::{AudioReceiver, VolumePanning},
    };
    use dcl_component::SceneEntityId;
    use dcl_types::SceneId;
    use scene_runner::{
        initialize_scene::{LiveScenes, PortableScenes, ScenePointers},
        update_world::lights::LightSwitches,
    };

    use crate::active_scene::ActiveInspectionScene;

    fn app() -> App {
        let mut app = App::new();
        app.init_resource::<IsolatedView>()
            .init_resource::<Isolation>()
            .init_resource::<SuperUserRaycastScene>()
            .add_plugins((
                HierarchyPropagatePlugin::<RenderLayers>::default(),
                HierarchyPropagatePlugin::<Isolated>::default(),
            ))
            .add_systems(
                Update,
                (show_marked, hide_unmarked, filter_raycasts)
                    .chain()
                    .after(PropagateSet::<Isolated>::default())
                    .after(PropagateSet::<RenderLayers>::default()),
            );
        app
    }

    fn layers(app: &App, entity: Entity) -> RenderLayers {
        app.world()
            .get::<RenderLayers>(entity)
            .cloned()
            .unwrap_or_default()
    }

    fn mark(app: &mut App, entity: Entity) {
        app.world_mut()
            .entity_mut(entity)
            .insert(Propagate(Isolated));
        app.update();
    }

    fn unmark(app: &mut App, entity: Entity) {
        app.world_mut()
            .entity_mut(entity)
            .remove::<Propagate<Isolated>>();
        app.update();
    }

    #[test]
    fn each_part_keeps_its_own_layers_and_gets_them_back() {
        let mut app = app();
        let root = app.world_mut().spawn_empty().id();
        // an avatar's part has a second layer; a part of a scene's camera layer has its own source,
        // and only the texture camera of that layer draws it
        let two = RenderLayers::default().with(1);
        let double = app.world_mut().spawn((two.clone(), ChildOf(root))).id();
        let filmed = RenderLayers::layer(20);
        let part = app
            .world_mut()
            .spawn((Propagate(filmed.clone()), ChildOf(root)))
            .id();
        let inside = app.world_mut().spawn(ChildOf(part)).id();
        let filming = app
            .world_mut()
            .spawn((Camera::default(), filmed.clone(), ChildOf(root)))
            .id();
        let filming_all = app
            .world_mut()
            .spawn((Camera::default(), RenderLayers::default(), ChildOf(root)))
            .id();
        let outside = app.world_mut().spawn_empty().id();
        app.update();

        mark(&mut app, root);
        assert_eq!(
            layers(&app, root),
            ISOLATED_RENDERLAYER.union(&RenderLayers::default())
        );
        assert_eq!(layers(&app, double), two.union(&ISOLATED_RENDERLAYER));
        assert_eq!(layers(&app, part), filmed);
        assert_eq!(layers(&app, inside), filmed);
        assert_eq!(layers(&app, filming), filmed);
        assert_eq!(layers(&app, filming_all), RenderLayers::default());
        assert_eq!(layers(&app, outside), RenderLayers::default());

        unmark(&mut app, root);
        assert_eq!(layers(&app, root), RenderLayers::default());
        assert_eq!(layers(&app, double), two);
        assert_eq!(layers(&app, part), filmed);
        assert_eq!(layers(&app, inside), filmed);
    }

    #[test]
    fn a_lamp_in_view_takes_no_shadow_from_what_is_out_of_view() {
        let lamp = || LightEntity {
            scene: Entity::PLACEHOLDER,
            enabled: true,
            shadows_enabled: true,
            range: 10.0,
        };
        let mut app = app();
        let two = RenderLayers::default().with(1);
        let root = app.world_mut().spawn((lamp(), two.clone())).id();
        let filming = RenderLayers::layer(20);
        let filmed = app
            .world_mut()
            .spawn((lamp(), Propagate(filming.clone()), ChildOf(root)))
            .id();
        // a glTF's node, before its light is read
        let node = app.world_mut().spawn(ChildOf(root)).id();
        let hidden = app.world_mut().spawn_empty().id();

        mark(&mut app, root);
        assert_eq!(layers(&app, root), ISOLATED_RENDERLAYER);
        assert!(!layers(&app, root).intersects(&layers(&app, hidden)));
        assert_eq!(layers(&app, filmed), filming);
        app.world_mut().entity_mut(node).insert(lamp());
        app.update();
        assert_eq!(layers(&app, node), ISOLATED_RENDERLAYER);
        // its own layers change while it is in view
        let three = two.clone().with(2);
        app.world_mut().entity_mut(root).insert(three.clone());
        app.update();
        assert_eq!(layers(&app, root), ISOLATED_RENDERLAYER);

        unmark(&mut app, root);
        assert_eq!(layers(&app, root), three);
        assert_eq!(layers(&app, node), RenderLayers::default());
        assert_eq!(layers(&app, filmed), filming);
        assert!(app.world().get::<LampLayers>(root).is_none());
    }

    #[test]
    fn a_lamp_that_leaves_has_the_layers_of_where_it_went() {
        let lamp = || LightEntity {
            scene: Entity::PLACEHOLDER,
            enabled: true,
            shadows_enabled: true,
            range: 10.0,
        };
        let mut app = app();
        let two = RenderLayers::default().with(1);
        let filming = RenderLayers::layer(20);
        let world = app.world_mut();
        let root = world.spawn_empty().id();
        let group = world.spawn((Propagate(two.clone()), ChildOf(root))).id();
        let [to_filmed, to_plain] =
            std::array::from_fn(|_| world.spawn((lamp(), ChildOf(group))).id());
        let own = world.spawn((lamp(), two.clone(), ChildOf(root))).id();
        let filmed = world.spawn(Propagate(filming.clone())).id();
        let plain = world.spawn_empty().id();
        app.update();

        mark(&mut app, root);
        for lamp in [to_filmed, to_plain, own] {
            assert_eq!(layers(&app, lamp), ISOLATED_RENDERLAYER);
        }
        for (lamp, parent) in [(to_filmed, filmed), (to_plain, plain), (own, plain)] {
            app.world_mut().entity_mut(lamp).insert(ChildOf(parent));
        }
        for _ in 0..2 {
            app.update();
            assert_eq!(layers(&app, to_filmed), filming);
            assert_eq!(layers(&app, to_plain), RenderLayers::default());
            assert_eq!(layers(&app, own), two);
        }
        unmark(&mut app, root);
        assert_eq!(layers(&app, to_filmed), filming);
        assert_eq!(layers(&app, to_plain), RenderLayers::default());
        assert_eq!(layers(&app, own), two);
        for lamp in [to_filmed, to_plain, own] {
            assert!(app.world().get::<LampLayers>(lamp).is_none());
        }
    }

    #[test]
    fn a_lamp_that_stays_follows_the_layers_its_scene_gives_it() {
        let filming = RenderLayers::layer(20);
        let both = RenderLayers::from_layers(&[0, 20]);
        // what its scene last asks for, and the layers the lamp then has in view and after
        for (last, in_view, after) in [
            (Some(both.clone()), ISOLATED_RENDERLAYER, both),
            (Some(filming.clone()), filming.clone(), filming),
            (None, ISOLATED_RENDERLAYER, RenderLayers::default()),
        ] {
            let mut app = app();
            let root = app.world_mut().spawn_empty().id();
            let lamp = LightEntity {
                scene: Entity::PLACEHOLDER,
                enabled: true,
                shadows_enabled: true,
                range: 10.0,
            };
            let lamp = app.world_mut().spawn((lamp, ChildOf(root))).id();
            mark(&mut app, root);
            assert_eq!(layers(&app, lamp), ISOLATED_RENDERLAYER);
            for asked in [Some(RenderLayers::from_layers(&[1, 20])), last] {
                let mut root = app.world_mut().entity_mut(root);
                match asked {
                    Some(layers) => root.insert(Propagate(layers)),
                    None => root.remove::<Propagate<RenderLayers>>(),
                };
                app.update();
            }
            assert_eq!(layers(&app, lamp), in_view);
            unmark(&mut app, root);
            assert_eq!(layers(&app, lamp), after);
            assert!(app.world().get::<LampLayers>(lamp).is_none());
        }
    }

    #[test]
    fn a_part_that_arrives_or_changes_layers_later_is_shown() {
        let mut app = app();
        let root = app.world_mut().spawn_empty().id();
        mark(&mut app, root);

        let late = app
            .world_mut()
            .spawn((MeshTag(7), SceneBoundMesh, Mesh3d::default(), ChildOf(root)))
            .id();
        // a particle emitter's tag is not made of the scene material's bits
        let emitter = app
            .world_mut()
            .spawn((MeshTag(7), Mesh3d::default(), ChildOf(root)))
            .id();
        app.update();
        assert!(layers(&app, late).intersects(&ISOLATED_RENDERLAYER));
        assert_eq!(
            app.world().get::<MeshTag>(late).unwrap().0,
            7 | SCENE_MATERIAL_NO_BOUNDS_MESH_TAG
        );
        assert!(layers(&app, emitter).intersects(&ISOLATED_RENDERLAYER));
        assert_eq!(app.world().get::<MeshTag>(emitter).unwrap().0, 7);

        app.world_mut()
            .entity_mut(late)
            .insert(Propagate(RenderLayers::layer(20)));
        app.update();
        assert_eq!(layers(&app, late), RenderLayers::layer(20));
        let both = RenderLayers::from_layers(&[0, 20]);
        app.world_mut()
            .entity_mut(late)
            .insert(Propagate(both.clone()));
        app.update();
        assert_eq!(layers(&app, late), both.union(&ISOLATED_RENDERLAYER));
        app.world_mut()
            .entity_mut(late)
            .remove::<Propagate<RenderLayers>>();
        app.update();
        assert!(layers(&app, late).intersects(&ISOLATED_RENDERLAYER));

        unmark(&mut app, root);
        assert_eq!(layers(&app, late), RenderLayers::default());
        assert_eq!(app.world().get::<MeshTag>(late).unwrap().0, 7);
    }

    #[test]
    fn the_pointer_meets_only_what_the_main_camera_shows() {
        let mut app = app();
        let scene = app.world_mut().spawn_empty().id();
        let mut part = |id: u16, parent: Entity| {
            let id = SceneEntityId::new(id, 0);
            let entity = SceneEntity {
                root: scene,
                scene_id: SceneId::DUMMY,
                id,
            };
            // no mesh: a collider can be all there is of an entity
            app.world_mut().spawn((entity, ChildOf(parent))).id()
        };
        let root = part(600, scene);
        let filmed = part(601, root);
        part(602, scene);
        let film = |app: &mut App, layers: RenderLayers| {
            app.world_mut().entity_mut(filmed).insert(Propagate(layers));
            app.update();
        };
        let met = |app: &App| {
            let only = &app.world().resource::<SuperUserRaycastScene>().only;
            only.as_ref().map(|(only_in, ids)| {
                assert_eq!(*only_in, scene);
                let mut ids: Vec<_> = ids.iter().map(|id| id.id).collect();
                ids.sort();
                ids
            })
        };
        let private = RenderLayers::layer(20);
        film(&mut app, private.clone());

        app.world_mut().resource_mut::<IsolatedView>().shown = true;
        app.world_mut().resource_mut::<Isolation>().shown = Some(Shown { scene, root });
        mark(&mut app, root);
        assert_eq!(met(&app), Some(vec![600]));
        film(&mut app, RenderLayers::from_layers(&[0, 20]));
        assert_eq!(met(&app), Some(vec![600, 601]));
        film(&mut app, private);
        assert_eq!(met(&app), Some(vec![600]));
        app.world_mut()
            .entity_mut(filmed)
            .remove::<Propagate<RenderLayers>>();
        app.update();
        assert_eq!(met(&app), Some(vec![600, 601]));

        app.world_mut().resource_mut::<IsolatedView>().shown = false;
        unmark(&mut app, root);
        assert_eq!(met(&app), None);
    }

    #[test]
    fn a_part_that_leaves_is_hidden() {
        let mut app = app();
        let root = app.world_mut().spawn_empty().id();
        let part = app.world_mut().spawn(ChildOf(root)).id();
        let elsewhere = app.world_mut().spawn_empty().id();
        mark(&mut app, root);
        app.world_mut().entity_mut(part).insert(ChildOf(elsewhere));
        app.update();
        assert_eq!(layers(&app, part), RenderLayers::default());
    }

    #[test]
    fn what_changes_in_view_is_not_undone_by_off() {
        let mut app = app();
        let root = app.world_mut().spawn_empty().id();
        let filming = RenderLayers::layer(20);
        let filmed = app.world_mut().spawn(Propagate(filming.clone())).id();
        let mesh = || (MeshTag(7), SceneBoundMesh, Mesh3d::default(), ChildOf(root));
        let [moved, tagged, bare, deleted] =
            std::array::from_fn(|_| app.world_mut().spawn(mesh()).id());
        let tag = |app: &App, mesh: Entity| app.world().get::<MeshTag>(mesh).map(|tag| tag.0);
        mark(&mut app, root);

        let world = app.world_mut();
        world.entity_mut(moved).insert(ChildOf(filmed));
        // other bits of the scene material, and a material taken away and put back
        world.entity_mut(tagged).insert(MeshTag(9));
        world
            .entity_mut(bare)
            .remove::<(MeshTag, SceneBoundMesh)>()
            .insert((MeshTag(3), SceneBoundMesh));
        app.update();
        assert_eq!(layers(&app, moved), filming);
        assert_eq!(tag(&app, moved), Some(7));
        for (mesh, own) in [(tagged, 9), (bare, 3)] {
            let shown = own | SCENE_MATERIAL_NO_BOUNDS_MESH_TAG;
            assert_eq!(tag(&app, mesh), Some(shown));
        }

        // its material goes, and another entity altogether, on the frame of `off`
        app.world_mut()
            .entity_mut(bare)
            .remove::<(MeshTag, SceneBoundMesh)>();
        app.world_mut().entity_mut(deleted).despawn();
        unmark(&mut app, root);
        assert_eq!(layers(&app, moved), filming);
        assert_eq!(tag(&app, tagged), Some(9));
        assert_eq!(layers(&app, tagged), RenderLayers::default());
        assert_eq!(tag(&app, bare), None);
    }

    #[test]
    fn the_view_changes_on_the_frame_its_light_is_applied() {
        let mut app = app();
        app.init_resource::<SceneGlobalLight>()
            .add_systems(PreUpdate, change_view);
        let world = app.world_mut();
        let camera = world
            .spawn((
                PrimaryCamera::default(),
                Camera::default(),
                RenderLayers::default(),
            ))
            .id();
        let [scene, first, second] = std::array::from_fn(|_| world.spawn_empty().id());
        let ask = |app: &mut App, root: Option<Entity>| {
            let world = app.world_mut();
            world.resource_mut::<IsolatedView>().asked = root.is_some();
            world.resource_mut::<Isolation>().asked = Some(root.map(|root| Shown { scene, root }));
            app.update();
        };
        let lit = |app: &mut App, isolated: bool| {
            app.world_mut().resource_mut::<SceneGlobalLight>().isolated = isolated;
            app.update();
        };
        let world_layers = RenderLayers::default();
        let in_view = world_layers.clone().union(&ISOLATED_RENDERLAYER);

        ask(&mut app, Some(first));
        assert_eq!(layers(&app, camera), world_layers);
        assert_eq!(layers(&app, first), world_layers);
        lit(&mut app, true);
        assert_eq!(layers(&app, camera), ISOLATED_RENDERLAYER);
        assert_eq!(layers(&app, first), in_view);
        // the light of one entity shown alone is that of another
        ask(&mut app, Some(second));
        assert_eq!(layers(&app, first), world_layers);
        assert_eq!(layers(&app, second), in_view);

        // from an entity to what it hangs from: what hangs from the first is marked again a frame
        // later
        let leaf = app.world_mut().spawn(ChildOf(second)).id();
        let outer = app.world_mut().spawn_empty().id();
        app.world_mut().entity_mut(second).insert(ChildOf(outer));
        app.update();
        assert_eq!(layers(&app, leaf), in_view);
        ask(&mut app, Some(outer));
        app.update();
        for part in [outer, second, leaf] {
            assert_eq!(layers(&app, part), in_view);
        }
        // the one shown before is a part like any other: it is hidden when it leaves
        app.world_mut().entity_mut(second).insert(ChildOf(scene));
        app.update();
        assert_eq!(layers(&app, second), world_layers);
        assert_eq!(layers(&app, leaf), world_layers);
        ask(&mut app, Some(second));
        assert_eq!(layers(&app, outer), world_layers);
        assert_eq!(layers(&app, leaf), in_view);

        ask(&mut app, None);
        assert_eq!(layers(&app, camera), ISOLATED_RENDERLAYER);
        assert_eq!(layers(&app, second), in_view);
        lit(&mut app, false);
        assert_eq!(layers(&app, camera), world_layers);
        assert_eq!(layers(&app, second), world_layers);
    }

    /// The plugin as it runs, with a main camera at the origin.
    fn plugin_app() -> App {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            HierarchyPropagatePlugin::<RenderLayers>::default(),
            EditorIsolatePlugin,
        ))
        .configure_sets(
            Update,
            (
                SceneSets::Init,
                SceneSets::PostLoop,
                SceneSets::RestrictedActions,
            )
                .chain(),
        )
        .init_resource::<IsolatedView>()
        .init_resource::<SceneGlobalLight>()
        .init_resource::<SuperUserRaycastScene>()
        .init_resource::<PendingConsoleResponses>();
        let camera = app
            .world_mut()
            .spawn((
                PrimaryCamera::default(),
                Camera::default(),
                RenderLayers::default(),
                AudioReceiver::default(),
                GlobalTransform::IDENTITY,
            ))
            .id();
        app.insert_resource(PrimaryCameraRes(camera));
        app.update();
        app
    }

    /// The frame on which the view changes.
    fn show(app: &mut App, shown: Option<Shown>) {
        let world = app.world_mut();
        world.resource_mut::<IsolatedView>().asked = shown.is_some();
        world.resource_mut::<SceneGlobalLight>().isolated = shown.is_some();
        world.resource_mut::<Isolation>().asked = Some(shown);
        app.update();
    }

    #[test]
    fn a_sound_out_of_view_is_heard_by_no_camera() {
        let mut app = plugin_app();
        let world = app.world_mut();
        let at = GlobalTransform::IDENTITY;
        // a texture camera with volume, in the same place
        world.spawn((Camera::default(), AudioReceiver::default(), at));
        let scene = world.spawn_empty().id();
        let [root, outside] = std::array::from_fn(|_| world.spawn(at).id());
        let gains = |app: &mut App| {
            let mut state = SystemState::<VolumePanning>::new(app.world_mut());
            [root, outside].map(|sound| {
                let layers = layers(app, sound);
                let pan = state.get(app.world());
                [false, true].map(|global| {
                    let emitter = AudioEmitter {
                        global,
                        ..default()
                    };
                    pan.emitter_volume_and_panning(&emitter, Some(&at), Some(&layers))
                        .0
                })
            })
        };
        let world = gains(&mut app);
        assert!(world[0][0] > 0.0 && world[0] == world[1]);
        show(&mut app, Some(Shown { scene, root }));
        assert_eq!(gains(&mut app), [world[0], [0.0, 0.0]]);
        show(&mut app, None);
        assert_eq!(gains(&mut app), world);
    }

    #[test]
    fn a_lamp_in_view_is_lit_from_the_first_frame_among_more_than_can_be() {
        let mut app = plugin_app();
        let mut config = AppConfig::default();
        config.graphics.light_count = 6;
        app.insert_resource(config)
            .init_resource::<LightSwitches>()
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .add_systems(
                Update,
                manage_shadow_casters.in_set(SceneSets::RestrictedActions),
            );
        let world = app.world_mut();
        world.spawn((PrimaryUser::default(), GlobalTransform::default()));
        let scene = world
            .spawn((GlobalTransform::default(), InheritedVisibility::VISIBLE))
            .id();
        let mut lamp = |distance: f32| {
            let light = LightEntity {
                scene,
                enabled: true,
                shadows_enabled: false,
                range: 10.0,
            };
            let at = GlobalTransform::from_xyz(distance, 0.0, 0.0);
            world
                .spawn((light, PointLight::default(), at, ChildOf(scene)))
                .id()
        };
        let nearer: [Entity; 6] = std::array::from_fn(|_| lamp(1.0));
        let root = lamp(2.0);
        let lit = |app: &App| {
            let lit = |lamp| app.world().get::<Visibility>(lamp) == Some(&Visibility::Visible);
            (nearer.map(lit), lit(root))
        };
        app.update();
        assert_eq!(lit(&app), ([true; 6], false));
        show(&mut app, Some(Shown { scene, root }));
        assert_eq!(lit(&app), ([false; 6], true));
        show(&mut app, None);
        assert_eq!(lit(&app), ([true; 6], false));
    }

    #[test]
    fn off_waits_for_the_world_and_a_refused_command_changes_nothing() {
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .add_event::<ConsoleCommandEntered>()
            .add_event::<PrintConsoleLine>()
            .init_resource::<ActiveInspectionScene>()
            .init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<IsolatedView>()
            .init_resource::<Isolation>()
            .init_resource::<PendingConsoleResponses>()
            .init_resource::<Waits<IsolateWait>>()
            .add_systems(Update, editor_isolate_cmd);
        let off = |app: &mut App| {
            app.world_mut().send_event(ConsoleCommandEntered {
                command_name: "/editor_isolate".into(),
                args: vec![OFF.into()],
                responder: None,
            });
            app.update();
            let isolation = app.world().resource::<Isolation>();
            let asked = app.world().resource::<IsolatedView>().asked;
            (isolation.round, isolation.asked.is_some(), asked)
        };
        // with nothing shown it is answered at once
        assert_eq!(off(&mut app), (0, false, false));
        app.world_mut().resource_mut::<IsolatedView>().asked = true;
        assert_eq!(off(&mut app), (1, true, false));
        // a second one waits beside the first, in the same round, or that one would fail
        app.world_mut().resource_mut::<IsolatedView>().shown = true;
        assert_eq!(off(&mut app), (1, true, false));
        app.world_mut().resource_mut::<IsolatedView>().shown = false;
        app.world_mut().resource_mut::<Isolation>().asked = None;
        assert_eq!(off(&mut app), (1, false, false));

        let world = app.world_mut();
        world.resource_mut::<IsolatedView>().asked = true;
        world.resource_mut::<Isolation>().asked = None;
        world.resource_scope(|world, mut waits: Mut<Waits<IsolateWait>>| {
            let mut pending = world.resource_mut::<PendingConsoleResponses>();
            let wait = || IsolateWait {
                root: None,
                round: 0,
            };
            while waits.push(wait(), None, 0.0, &mut pending, None) {}
        });
        assert_eq!(off(&mut app), (1, false, true));
    }

    #[test]
    fn off_answers_once_the_world_has_been_presented() {
        let mut app = App::new();
        app.add_plugins(MinimalPlugins)
            .init_resource::<Isolation>()
            .init_resource::<PendingConsoleResponses>()
            .init_resource::<Waits<IsolateWait>>()
            .add_systems(Last, answer_isolate_waits);
        let off = IsolateWait {
            root: None,
            round: 0,
        };
        app.world_mut()
            .resource_scope(|world, mut waits: Mut<Waits<IsolateWait>>| {
                let mut pending = world.resource_mut::<PendingConsoleResponses>();
                assert!(waits.push(off, None, 0.0, &mut pending, None));
            });
        let waiting = |app: &App| !app.world().resource::<Waits<IsolateWait>>().is_empty();
        for _ in 0..PRESENT_FRAMES {
            app.update();
            assert!(waiting(&app));
        }
        app.update();
        assert!(!waiting(&app));
    }

    #[test]
    fn counts_the_models_still_to_come() {
        let mut models = Models::default();
        for state in [ModelState::Shown, ModelState::Failed, ModelState::Loading] {
            models.add(state);
        }
        models.add(ModelState::Loading);
        assert_eq!(
            models,
            Models {
                all: 4,
                failed: 1,
                loading: 2
            }
        );
    }
}
