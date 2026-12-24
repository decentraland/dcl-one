//! `/editor_isolate <entity> [timeout_ms]`: the main camera shows one entity of the inspected
//! scene and what hangs from it, alone on a plain colour, in its own place. `/editor_isolate off`
//! shows the world again.
//!
//! The entity is marked `Isolated`, and the mark spreads over its descendants, those that arrive
//! later included. A marked entity in a layer of the main camera gains `ISOLATED_RENDERLAYER`
//! beside the layers it has, and its meshes are drawn whole outside the scene's bounds. The main
//! camera then draws and hears that layer only, so everything else goes with one rule: the scene,
//! the landscape, the sky, avatars, lamps and positioned sounds. What the main camera did not draw
//! before stays out, such as a part in a camera layer of its scene. The system scene and the
//! editor's own meshes are marked too. The light is a fixed one (`IsolatedView`), and raycasts of
//! the system scene pass through what is not shown. Nothing in the scene's data changes, and `off`
//! takes away what the mark added.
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
    structs::{IsolatedView, PrimaryCamera, ISOLATED_RENDERLAYER},
    util::AudioReceiver,
};
use console::{DoAddConsoleCommand, PendingConsoleResponses};
use scene_material::{SceneBoundMesh, SCENE_MATERIAL_NO_BOUNDS_MESH_TAG};
use scene_runner::{
    initialize_scene::SuperUserScene,
    renderer_context::RendererSceneContext,
    update_scene::raycast_result::SuperUserRaycastOnly,
    update_world::gltf_container::{GltfAssetFailed, GltfDefinition, GltfProcessed},
    SceneEntity,
};
use serde_json::json;

use crate::{
    active_scene::SceneResolver, editor_instances::InstanceSet, editor_mesh::EditorMeshRoot,
    read_commands::parse_entity_id, waits::Waits,
};

/// Behind the entity.
const BACKGROUND: Color = Color::srgb(0.125, 0.125, 0.15);
/// Frames after the last model is in place until its first frame has been presented: the render
/// world draws a frame while the main world runs the next one.
const PRESENT_FRAMES: u32 = 2;
const DEFAULT_WAIT_MS: u64 = 10_000;
/// The answer to `off`.
const OFF: &str = "off";

pub(crate) struct EditorIsolatePlugin;

impl Plugin for EditorIsolatePlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<IsolatedView>()
            .init_resource::<Isolation>()
            .init_resource::<SuperUserRaycastOnly>()
            .init_resource::<Waits<IsolateWait>>()
            .add_plugins(HierarchyPropagatePlugin::<Isolated>::default())
            .add_preview_console_command::<EditorIsolateCommand, _>(editor_isolate_cmd);

        // on the frame that turns the view off too, which takes the marks away
        let in_use = |view: Res<IsolatedView>| view.0 || view.is_changed();
        app.configure_sets(
            Update,
            PropagateSet::<Isolated>::default()
                .after(SceneSets::PostLoop)
                .run_if(in_use),
        )
        .add_systems(
            Update,
            (
                mark_editor_roots.before(PropagateSet::<Isolated>::default()),
                (show_marked, hide_unmarked, filter_raycasts)
                    .after(PropagateSet::<Isolated>::default())
                    .after(PropagateSet::<RenderLayers>::default()),
            )
                .after(SceneSets::PostLoop)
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

/// What is shown alone, and what the main camera had before.
#[derive(Resource, Default)]
struct Isolation {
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
    hears: Option<RenderLayers>,
}

#[derive(SystemParam)]
struct MainCamera<'w, 's> {
    camera: Query<
        'w,
        's,
        (
            &'static mut Camera,
            &'static mut RenderLayers,
            Option<&'static mut AudioReceiver>,
        ),
        With<PrimaryCamera>,
    >,
}

impl MainCamera<'_, '_> {
    fn isolate(&mut self) -> Option<CameraBefore> {
        let (mut camera, mut layers, receiver) = self.camera.single_mut().ok()?;
        let clear_color = std::mem::replace(
            &mut camera.clear_color,
            ClearColorConfig::Custom(BACKGROUND),
        );
        let hears = receiver
            .map(|mut heard| std::mem::replace(&mut heard.layers, ISOLATED_RENDERLAYER.clone()));
        Some(CameraBefore {
            layers: std::mem::replace(&mut *layers, ISOLATED_RENDERLAYER.clone()),
            clear_color,
            hears,
        })
    }

    fn restore(&mut self, before: CameraBefore) {
        let Ok((mut camera, mut layers, receiver)) = self.camera.single_mut() else {
            return;
        };
        *layers = before.layers;
        camera.clear_color = before.clear_color;
        if let (Some(mut receiver), Some(hears)) = (receiver, before.hears) {
            receiver.layers = hears;
        }
    }
}

fn editor_isolate_cmd(
    mut commands: Commands,
    mut input: ConsoleCommand<EditorIsolateCommand>,
    resolver: SceneResolver,
    roots: Query<Entity, With<Propagate<Isolated>>>,
    time: Res<Time<Real>>,
    mut view: ResMut<IsolatedView>,
    mut isolation: ResMut<Isolation>,
    mut camera: MainCamera,
    mut waits: ResMut<Waits<IsolateWait>>,
    mut pending: ResMut<PendingConsoleResponses>,
) {
    while let Some(Ok(cmd)) = input.take() {
        if cmd.entity == "off" {
            for root in &roots {
                commands.entity(root).try_remove::<Propagate<Isolated>>();
            }
            // a target marked by a command of this same frame
            if let Some(shown) = isolation.shown.take() {
                if let Ok(mut root) = commands.get_entity(shown.root) {
                    root.try_remove::<Propagate<Isolated>>();
                }
            }
            if let Some(before) = isolation.camera.take() {
                camera.restore(before);
            }
            if !view.0 {
                input.reply_ok(OFF);
                continue;
            }
            view.0 = false;
            isolation.round += 1;
            waits.push(
                IsolateWait {
                    root: None,
                    round: isolation.round,
                    deadline: f64::MAX,
                },
                None,
                time.elapsed_secs_f64(),
                &mut pending,
                input.take_responder(),
            );
            continue;
        }

        let shown = parse_entity_id(&cmd.entity).and_then(|id| {
            let (scene, context) = resolver.resolve()?;
            let root = context
                .bevy_entity(id)
                .ok_or_else(|| format!("the scene has no entity {}", cmd.entity))?;
            Ok(Shown { scene, root })
        });
        let shown = match shown {
            Ok(shown) => shown,
            Err(e) => {
                input.reply_failed(e);
                continue;
            }
        };

        if let Some(before) = isolation.shown.take().filter(|b| b.root != shown.root) {
            if let Ok(mut root) = commands.get_entity(before.root) {
                root.try_remove::<Propagate<Isolated>>();
            }
        }
        commands.entity(shown.root).try_insert(Propagate(Isolated));
        if isolation.camera.is_none() {
            isolation.camera = camera.isolate();
        }
        view.set_if_neq(IsolatedView(true));
        isolation.round += 1;

        let ms = cmd
            .timeout_ms
            .unwrap_or(DEFAULT_WAIT_MS)
            .min(crate::waits::MAX_WAIT_MS);
        let now = time.elapsed_secs_f64();
        waits.push(
            IsolateWait {
                root: Some(shown.root),
                round: isolation.round,
                deadline: now + ms as f64 / 1000.0,
            },
            Some(crate::waits::MAX_WAIT_MS),
            now,
            &mut pending,
            input.take_responder(),
        );
        isolation.shown = Some(shown);
    }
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
    if view.0 {
        for root in &roots {
            commands.entity(root).try_insert(Propagate(Isolated));
        }
    }
}

/// Adds the layer to what is marked and in the main camera's layers, and the mesh tag, again
/// whenever another system wrote them. A camera's layers are what it draws, not where it is: a
/// texture camera under a marked entity keeps its own.
fn show_marked(
    mut commands: Commands,
    isolation: Res<Isolation>,
    layers: Query<
        (Entity, Option<&RenderLayers>),
        (
            With<Isolated>,
            Without<Camera>,
            Or<(Added<Isolated>, Changed<RenderLayers>)>,
        ),
    >,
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
        if layers.intersects(&camera_layers) && !layers.intersects(&ISOLATED_RENDERLAYER) {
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

/// Takes from an entity that lost its mark what `show_marked` added.
fn hide_unmarked(
    mut commands: Commands,
    mut unmarked: RemovedComponents<Isolated>,
    layers: Query<&RenderLayers, Without<Isolated>>,
    mut meshes: Query<(&mut MeshTag, &mut Mesh3d), (With<SceneBoundMesh>, Without<Isolated>)>,
) {
    for entity in unmarked.read() {
        if let Ok(layers) = layers.get(entity) {
            let mut rest = layers.clone();
            for layer in ISOLATED_RENDERLAYER.iter() {
                rest = rest.without(layer);
            }
            commands.entity(entity).try_insert(rest);
        }
        if let Ok((mut tag, mut mesh)) = meshes.get_mut(entity) {
            tag.0 &= !SCENE_MATERIAL_NO_BOUNDS_MESH_TAG;
            mesh.set_changed();
        }
    }
}

/// Tells the system scene's raycasts which entities are in view.
fn filter_raycasts(
    view: Res<IsolatedView>,
    isolation: Res<Isolation>,
    added: Query<(), Added<Isolated>>,
    mut removed: RemovedComponents<Isolated>,
    shown: Query<&SceneEntity, With<Isolated>>,
    mut only: ResMut<SuperUserRaycastOnly>,
) {
    let changed = !added.is_empty() || removed.read().count() > 0 || isolation.is_changed();
    if !view.0 {
        only.0 = None;
    } else if changed {
        let scene = isolation.shown.as_ref().map(|shown| shown.scene);
        let entities: HashSet<_> = shown
            .iter()
            .filter(|entity| Some(entity.root) == scene)
            .map(|entity| entity.id)
            .collect();
        only.0 = Some(Arc::new(entities));
    }
}

struct IsolateWait {
    /// what is to be shown alone, or none for the world
    root: Option<Entity>,
    round: u32,
    deadline: f64,
}

/// How far the models in view are.
#[derive(Default, Debug, PartialEq, Clone, Copy)]
struct Models {
    all: usize,
    failed: usize,
    loading: usize,
}

impl Models {
    /// One more model: `changed` while a value just put may not have been acted on, so that what
    /// is processed could still be the previous model. A model that failed is processed too.
    fn add(&mut self, changed: bool, processed: bool, failed: bool) {
        self.all += 1;
        if changed || !(processed || failed) {
            self.loading += 1;
        } else if failed {
            self.failed += 1;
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
    let now = time.elapsed_secs_f64();
    let scene = isolation
        .shown
        .as_ref()
        .map(|shown| shown.scene)
        .filter(|scene| scenes.contains(*scene));
    let mut count = Models::default();
    for (entity, definition, processed, failed) in &models {
        if Some(entity.root) == scene {
            count.add(definition.is_changed(), processed, failed);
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

    waits.answer(
        now,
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
            (ready || now >= wait.deadline).then(|| {
                Ok(json!({
                    "models": count.all,
                    "failed": count.failed,
                    "loading": count.loading,
                })
                .to_string())
            })
        },
        |_| "not shown in time".into(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> App {
        let mut app = App::new();
        app.init_resource::<IsolatedView>()
            .init_resource::<Isolation>()
            .add_plugins((
                HierarchyPropagatePlugin::<RenderLayers>::default(),
                HierarchyPropagatePlugin::<Isolated>::default(),
            ))
            .add_systems(
                Update,
                (show_marked, hide_unmarked)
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
        // a lamp lights a second layer; a part of a scene's camera layer has its own source, and
        // only the texture camera of that layer draws it
        let lamp = RenderLayers::default().with(1);
        let light = app.world_mut().spawn((lamp.clone(), ChildOf(root))).id();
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
        assert_eq!(layers(&app, light), lamp.union(&ISOLATED_RENDERLAYER));
        assert_eq!(layers(&app, part), filmed);
        assert_eq!(layers(&app, inside), filmed);
        assert_eq!(layers(&app, filming), filmed);
        assert_eq!(layers(&app, filming_all), RenderLayers::default());
        assert_eq!(layers(&app, outside), RenderLayers::default());

        unmark(&mut app, root);
        assert_eq!(layers(&app, root), RenderLayers::default());
        assert_eq!(layers(&app, light), lamp);
        assert_eq!(layers(&app, part), filmed);
        assert_eq!(layers(&app, inside), filmed);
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
            deadline: f64::MAX,
        };
        app.world_mut()
            .resource_scope(|world, mut waits: Mut<Waits<IsolateWait>>| {
                let mut pending = world.resource_mut::<PendingConsoleResponses>();
                waits.push(off, None, 0.0, &mut pending, None);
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
        models.add(false, true, false); // shown
        models.add(true, true, false); // a new value, the old model still there
        models.add(false, false, false); // loading
        models.add(false, false, true); // cannot load
        models.add(false, true, true); // the same, once that is dealt with
        assert_eq!(
            models,
            Models {
                all: 5,
                failed: 2,
                loading: 2
            }
        );
    }
}
