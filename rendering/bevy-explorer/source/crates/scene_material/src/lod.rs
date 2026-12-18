//! Animated LOD selection for prebuilt SceneMaterial renderer sets.
use crate::SceneMaterial;
use bevy::{
    platform::collections::HashMap,
    prelude::*,
    render::{
        mesh::MeshTag,
        render_resource::ShaderDefVal,
        view::{RenderLayers, VisibilitySystems},
    },
    transform::TransformSystem,
};
use common::lod::{LodGroup, LodSettings, LodState};

// Leave the low reveal byte and the material style flags in bits 24..29 intact.
const SHIFT: u32 = 8;
const FADE: u32 = 0xffff << SHIFT;
const COARSE: u32 = 1 << 30;

pub(super) fn shader_defs() -> [ShaderDefVal; 3] {
    [
        ("LOD_FADE_MASK", FADE),
        ("LOD_FADE_SHIFT", SHIFT),
        ("LOD_COARSE", COARSE),
    ]
    .map(|(name, value)| ShaderDefVal::UInt(name.into(), value))
}

pub struct LodPlugin;

impl Plugin for LodPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<LodSettings>()
            .register_type::<LodGroup>()
            .register_type::<LodSettings>()
            .register_type::<LodState>()
            .add_systems(
                PostUpdate,
                (bind, select, apply)
                    .chain()
                    .after(TransformSystem::TransformPropagate)
                    .before(VisibilitySystems::VisibilityPropagate),
            );
    }
}

#[derive(Component)]
struct Member {
    owner: Entity,
    levels: Vec<usize>,
    original: Visibility,
}

// Rebuild membership only on authoring changes. A renderer shared across levels
// gets a single decision. Reject ownership conflicts rather than racing writes.
fn bind(
    mut commands: Commands,
    groups: Query<(Entity, &LodGroup)>,
    changed: Query<(), Changed<LodGroup>>,
    mut removed: RemovedComponents<LodGroup>,
    renderers: Query<(&Visibility, Option<&Member>), With<MeshMaterial3d<SceneMaterial>>>,
    members: Query<Entity, With<Member>>,
) {
    if removed.read().count() == 0 && changed.is_empty() {
        return;
    }

    let mut membership = HashMap::<Entity, Member>::default();
    for (owner, group) in &groups {
        if !group.enabled {
            continue;
        }
        for (i, level) in group.levels.iter().enumerate() {
            for &entity in &level.renderers {
                let Ok((visibility, previous)) = renderers.get(entity) else {
                    continue;
                };
                let member = membership.entry(entity).or_insert_with(|| Member {
                    owner,
                    levels: Vec::new(),
                    original: previous.map_or(*visibility, |m| m.original),
                });
                if member.owner != owner {
                    warn!("LOD renderer {entity:?} belongs to multiple groups");
                    member.owner = Entity::PLACEHOLDER;
                }
                member.levels.push(i);
            }
        }
    }
    for entity in &members {
        if !membership.contains_key(&entity) {
            // Keep original visibility until apply restores the draw.
            commands
                .entity(entity)
                .entry::<Member>()
                .and_modify(|mut m| m.levels.clear());
        }
    }
    for (entity, member) in membership {
        commands.entity(entity).insert(member);
    }
}

fn select(
    settings: Res<LodSettings>,
    time: Res<Time<Real>>,
    cameras: Query<
        (
            Entity,
            &Camera,
            &Projection,
            &GlobalTransform,
            Option<&RenderLayers>,
        ),
        With<Camera3d>,
    >,
    mut groups: Query<(
        &LodGroup,
        &GlobalTransform,
        Option<&RenderLayers>,
        &mut LodState,
    )>,
) {
    for (group, root, layers, mut state) in &mut groups {
        if !group.enabled || !group.valid(&settings) {
            state.set_if_neq(LodState::Inactive);
            continue;
        }
        let height = cameras
            .iter()
            .filter(|(entity, camera, _, _, mask)| {
                camera.is_active
                    && group.camera.is_none_or(|id| id == *entity)
                    && layers
                        .unwrap_or_default()
                        .intersects(mask.unwrap_or_default())
            })
            .filter_map(|(_, _, projection, transform, _)| {
                group.relative_height(root, transform, projection, &settings)
            })
            .reduce(f32::max)
            .unwrap_or(f32::MAX);
        let target = group.select(height);
        let duration = group
            .fade_seconds
            .unwrap_or(settings.cross_fade_animation_duration);
        let next = if group.forced_level.is_some() {
            LodState::Showing(target)
        } else {
            state.advance(target, time.delta_secs() / duration)
        };
        state.set_if_neq(next);
    }
}

fn fade_bits(weight: f32, coarse: bool) -> u32 {
    // Keep animated values away from zero, one and the half-way boundary
    // before truncating the magnitude to 16 bits.
    let value = if weight <= 0.5 {
        weight.clamp(0.001, 0.499)
    } else {
        weight.clamp(0.501, 0.999)
    };
    (((value * 65535.) as u32) << SHIFT) | if coarse { COARSE } else { 0 }
}

impl Member {
    fn draw(&self, state: LodState) -> (Visibility, u32) {
        let has = |level| self.levels.contains(&level);
        match state {
            LodState::Inactive => (self.original, 0),
            LodState::Showing(i) if has(i) => (self.original, 0),
            LodState::Showing(_) => (Visibility::Hidden, 0),
            LodState::Fading { fine, fine_weight } => match (has(fine), has(fine + 1)) {
                (true, true) => (self.original, 0),
                (false, false) => (Visibility::Hidden, 0),
                (a, _) => (self.original, fade_bits(fine_weight, !a)),
            },
        }
    }
}

fn apply(
    mut commands: Commands,
    groups: Query<&LodState, With<LodGroup>>,
    mut draws: Query<(Entity, &Member, &mut Visibility, &mut MeshTag, &mut Mesh3d)>,
) {
    for (entity, member, mut visibility, mut tag, mut mesh) in &mut draws {
        let state = groups
            .get(member.owner)
            .ok()
            .filter(|_| !member.levels.is_empty());
        let (visible, bits) = member.draw(state.copied().unwrap_or_default());
        visibility.set_if_neq(visible);
        let next = (tag.0 & !(FADE | COARSE)) | bits;
        if tag.set_if_neq(MeshTag(next)) {
            // Mesh extraction tracks Mesh3d changes.
            mesh.set_changed();
        }
        if state.is_none() {
            commands.entity(entity).remove::<Member>();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::lod::Lod;
    use std::time::Duration;

    #[test]
    fn lod_independent_views_override_and_disable() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let world = app.world_mut();
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(125));
        let [near, far] = [1., 10.].map(|z| {
            world
                .spawn((Camera3d::default(), Transform::from_xyz(0., 0., z)))
                .id()
        });
        let [a, b] = std::array::from_fn(|_| {
            world
                .spawn((
                    Mesh3d::default(),
                    MeshTag(0),
                    MeshMaterial3d::<SceneMaterial>::default(),
                ))
                .id()
        });
        let mut group = LodGroup::new(1., [Lod::new(0.5, [a]), Lod::new(0., [b])]);
        group.camera = Some(far);
        group.fade_seconds = Some(0.25);
        let root = world.spawn(group).id();
        app.update();
        let state = |app: &App| *app.world().get::<LodState>(root).unwrap();
        assert_eq!(state(&app), LodState::Showing(1));
        app.world_mut().get_mut::<LodGroup>(root).unwrap().camera = None;
        app.update();
        app.update();
        assert_eq!(
            state(&app),
            LodState::Fading {
                fine: 0,
                fine_weight: 0.5
            }
        );
        app.world_mut()
            .get_mut::<LodGroup>(root)
            .unwrap()
            .forced_level = Some(1);
        app.update();
        assert_eq!(state(&app), LodState::Showing(1));
        app.world_mut().get_mut::<LodGroup>(root).unwrap().enabled = false;
        app.update();
        assert_eq!(state(&app), LodState::Inactive);
        for e in [a, b] {
            assert_eq!(
                app.world().get::<Visibility>(e),
                Some(&Visibility::Inherited)
            );
            assert_eq!(app.world().get::<MeshTag>(e).unwrap().0, 0);
        }
        app.world_mut().despawn(near);
        let mut group = app.world_mut().get_mut::<LodGroup>(root).unwrap();
        group.enabled = true;
        group.forced_level = None;
        app.update();
        assert_eq!(state(&app), LodState::Showing(1));
    }

    #[test]
    fn lod_owns_only_the_changing_draws() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let world = app.world_mut();
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(125));
        let camera = world
            .spawn((
                Camera3d::default(),
                Projection::Perspective(PerspectiveProjection {
                    fov: std::f32::consts::FRAC_PI_2,
                    ..default()
                }),
                Transform::from_xyz(0., 0., 1.),
            ))
            .id();
        let tag = 0x83000035;
        let [a, b, c, shared] = std::array::from_fn(|_| {
            world
                .spawn((
                    Mesh3d::default(),
                    MeshTag(tag),
                    MeshMaterial3d::<SceneMaterial>::default(),
                ))
                .id()
        });
        let group = world
            .spawn(LodGroup::new(
                2.,
                [
                    Lod::new(0.5, [a, shared]),
                    Lod::new(0.2, [b, shared]),
                    Lod::new(0.1, [c]),
                ],
            ))
            .id();
        let draw = |app: &App, e| {
            (
                *app.world().get::<Visibility>(e).unwrap(),
                app.world().get::<MeshTag>(e).unwrap().0,
            )
        };
        app.update();
        assert_eq!(draw(&app, a), (Visibility::Inherited, tag));
        assert_eq!(draw(&app, b), (Visibility::Hidden, tag));
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 3.;
        app.update();
        app.update();
        assert_eq!(draw(&app, a).1, tag | fade_bits(0.75, false));
        assert_eq!(draw(&app, b).1, tag | fade_bits(0.75, true));
        assert_eq!(draw(&app, shared), (Visibility::Inherited, tag));
        assert_eq!(draw(&app, c), (Visibility::Hidden, tag));
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 1.;
        app.update();
        assert_eq!(draw(&app, a), (Visibility::Inherited, tag));
        assert_eq!(draw(&app, b), (Visibility::Hidden, tag));
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 6.;
        app.update();
        assert_eq!(draw(&app, c), (Visibility::Inherited, tag));
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 11.;
        for _ in 0..5 {
            app.update();
        }
        for e in [a, b, c, shared] {
            assert_eq!(draw(&app, e), (Visibility::Hidden, tag));
        }
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 6.;
        app.update();
        assert_ne!(draw(&app, c).1, tag);
        app.world_mut().entity_mut(group).remove::<LodGroup>();
        app.update();
        for e in [a, b, c, shared] {
            assert_eq!(draw(&app, e), (Visibility::Inherited, tag));
            assert!(!app.world().entity(e).contains::<Member>());
        }
    }

    #[test]
    #[ignore = "requires a GPU"]
    fn lod_blue_noise_coverage() {
        check_coverage(pipeline_test::headless_app());
    }

    #[test]
    #[ignore = "requires a GPU"]
    fn lod_blue_noise_web_limits() {
        use bevy::render::{
            batching::gpu_preprocessing::{GpuPreprocessingMode, GpuPreprocessingSupport},
            RenderApp,
        };
        let mut app = pipeline_test::web_limited_app();
        // The native adapter advertises GPU preprocessing despite the web
        // fixture using CPU mesh batching. Keep the render phases in sync.
        app.sub_app_mut(RenderApp)
            .insert_resource(GpuPreprocessingSupport {
                max_supported_mode: GpuPreprocessingMode::None,
            });
        check_coverage(app);
    }

    fn check_coverage(mut app: App) {
        use crate::{SceneBound, EMPTY_SCENE_CELLS, SCENE_MATERIAL_NO_DITHERING_MESH_TAG};
        use bevy::{
            asset::RenderAssetUsages,
            core_pipeline::{
                prepass::{DepthPrepass, NormalPrepass},
                tonemapping::{DebandDither, Tonemapping},
            },
            render::{
                camera::RenderTarget,
                gpu_readback::{Readback, ReadbackComplete},
                render_resource::TextureUsages,
                storage::ShaderStorageBuffer,
            },
            time::TimeUpdateStrategy,
        };
        use std::sync::{Arc, Mutex};
        app.add_plugins((MaterialPlugin::<SceneMaterial>::default(), LodPlugin));
        app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
        app.finish();
        app.cleanup();
        let target = pipeline_test::render_target(&mut app);
        let errors = pipeline_test::gpu_errors(&app);
        let world = app.world_mut();
        let noise = world
            .resource::<Assets<Image>>()
            .get(&assets::LOD_NOISE)
            .unwrap()
            .data
            .clone()
            .unwrap();
        world
            .resource_mut::<Assets<Image>>()
            .get_mut(&target)
            .unwrap()
            .texture_descriptor
            .usage |= TextureUsages::COPY_SRC;
        world.resource_mut::<Assets<ShaderStorageBuffer>>().insert(
            EMPTY_SCENE_CELLS.id(),
            ShaderStorageBuffer::new(&[0; 8], RenderAssetUsages::RENDER_WORLD),
        );
        let mesh = world
            .resource_mut::<Assets<Mesh>>()
            .add(Rectangle::new(10., 10.));
        let [fine, coarse] = [
            (Color::srgb(1., 0., 0.), 0.),
            (Color::srgb(0., 1., 0.), 0.1),
        ]
        .map(|(color, z)| {
            let material = world
                .resource_mut::<Assets<SceneMaterial>>()
                .add(SceneMaterial {
                    base: StandardMaterial {
                        base_color: color,
                        unlit: true,
                        ..default()
                    },
                    extension: SceneBound::new_unbounded(),
                });
            world
                .spawn((
                    Mesh3d(mesh.clone()),
                    MeshTag(SCENE_MATERIAL_NO_DITHERING_MESH_TAG),
                    MeshMaterial3d(material),
                    Transform::from_xyz(0., 0., z),
                ))
                .id()
        });
        let root = world
            .spawn(LodGroup::new(
                1.,
                [Lod::new(0.5, [fine]), Lod::new(0., [coarse])],
            ))
            .id();
        let camera = world
            .spawn((
                Camera3d::default(),
                Camera {
                    target: RenderTarget::Image(target.clone().into()),
                    clear_color: ClearColorConfig::Custom(Color::BLACK),
                    ..default()
                },
                DepthPrepass,
                NormalPrepass,
                Msaa::Off,
                Tonemapping::None,
                DebandDither::Disabled,
                Transform::from_xyz(0., 0., 1.),
            ))
            .id();
        pipeline_test::compile_pipelines(&mut app);
        assert!(
            pipeline_test::fragment_pipelines(&app, "embedded://shaders/bound_material.wgsl") > 0
        );
        let reported = errors.lock().unwrap();
        assert!(reported.is_empty(), "{:?}", reported.first());
        drop(reported);
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 4.;
        app.update();
        for frame in 0..=4 {
            if frame != 0 {
                app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
                    125,
                )));
                app.update();
                app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
            }
            for _ in 0..4 {
                app.update();
            }
            let data: Arc<Mutex<Option<Vec<u8>>>> = default();
            let sink = data.clone();
            let readback = app
                .world_mut()
                .spawn(Readback::texture(target.clone()))
                .observe(move |event: Trigger<ReadbackComplete>| {
                    *sink.lock().unwrap() = Some(event.event().0.clone());
                })
                .id();
            for _ in 0..30 {
                app.update();
                if data.lock().unwrap().is_some() {
                    break;
                }
            }
            app.world_mut().despawn(readback);
            let bytes = data.lock().unwrap().take().expect("GPU readback");
            let (pixels, remainder) = bytes.as_chunks::<4>();
            assert!(remainder.is_empty());
            assert_eq!(pixels.len(), noise.len());
            // The green mesh is nearer. If its prepass and color masks differ
            // the fine mesh can lose pixels even with the right fade value.
            let threshold = [255, 192, 128, 64, 0][frame];
            for (pixel, &rank) in pixels.iter().zip(&noise) {
                assert_eq!(pixel[2] > pixel[1], rank < threshold);
            }
            let red = pixels.iter().filter(|p| p[2] > p[1]).count();
            let green = pixels.iter().filter(|p| p[1] > p[2]).count();
            println!(
                "{:?}: {red} red, {green} green",
                app.world().get::<LodState>(root)
            );
            assert_eq!(red + green, 4096);
            assert_eq!(red, [4080, 3072, 2048, 1024, 0][frame]);
        }
    }
}
