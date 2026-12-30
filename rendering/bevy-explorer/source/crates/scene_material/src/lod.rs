//! Animated LOD selection for prebuilt SceneMaterial renderer sets.
mod debug;
pub(crate) mod fades;
use fades::{FadeSlot, Fades};

use crate::{SceneMaterial, LOD_COARSE as COARSE, LOD_FADE_MASK as FADE, LOD_FADE_SHIFT as SHIFT};
use bevy::{
    diagnostic::{Diagnostic, DiagnosticPath, Diagnostics, DiagnosticsStore, RegisterDiagnostic},
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::{
        camera::CameraUpdateSystem,
        mesh::MeshTag,
        render_resource::ShaderDefVal,
        view::{RenderLayers, VisibilitySystems},
    },
    transform::TransformSystem,
};
use common::{
    lod::{LodGroup, LodHysteresis, LodSettings, LodState},
    sets::PostUpdateSets,
    structs::{IsolatedView, PrimaryCamera},
};

pub(super) fn shader_defs() -> [ShaderDefVal; 5] {
    [
        ("LOD_FADE_MASK", FADE),
        ("LOD_FADE_SHIFT", SHIFT),
        ("LOD_COARSE", COARSE),
        ("LOD_FIRST_SLOT", fades::FIRST_SLOT),
        ("LOD_SLOT_COUNT", fades::SLOT_COUNT as u32),
    ]
    .map(|(name, value)| ShaderDefVal::UInt(name.into(), value))
}

/// Installed by SceneBoundPlugin. Minimal apps without the material renderer
/// can install this directly to exercise selection and renderer transitions.
pub struct LodPlugin;

impl Plugin for LodPlugin {
    fn build(&self, app: &mut App) {
        #[cfg(not(feature = "webgl2"))]
        fades::install(app);
        app.register_required_components::<LodGroup, BoundRenderers>()
            .register_required_components::<LodGroup, FadeSlot>()
            .register_required_components::<LodGroup, Selection>()
            .add_observer(detach)
            .init_resource::<Fades>();
        app.init_resource::<LodSettings>()
            .init_resource::<IsolatedView>()
            .register_diagnostic(Diagnostic::new(TAG_WRITES))
            .register_diagnostic(Diagnostic::new(ENDPOINT_WRITES))
            .register_type::<LodGroup>()
            .register_type::<LodSettings>()
            .register_type::<LodState>()
            .configure_sets(
                PostUpdate,
                PostUpdateSets::LodSelect
                    .after(TransformSystem::TransformPropagate)
                    .after(CameraUpdateSystem)
                    .before(VisibilitySystems::VisibilityPropagate),
            )
            .add_systems(
                PostUpdate,
                (bind, select, fades::update_slots, apply)
                    .chain()
                    .in_set(PostUpdateSets::LodSelect),
            );
    }
    fn finish(&self, app: &mut App) {
        if app.is_plugin_added::<console::ConsolePlugin>() {
            debug::register(app);
        }
    }
}

#[derive(Component)]
struct Member {
    owner: Entity,
    levels: Vec<usize>,
    original: Visibility,
    last_written: Option<Visibility>,
    last_bits: u32,
}

/// Keep ownership on the group so streaming another group never scans this one.
#[derive(Component, Default)]
struct BoundRenderers {
    entities: Vec<Entity>,
    level_sizes: Vec<usize>,
}

fn clear(owner: Entity, bound: &mut BoundRenderers, members: &mut Query<&mut Member>) {
    bound.level_sizes.clear();
    for entity in bound.entities.drain(..) {
        if let Ok(mut m) = members.get_mut(entity) {
            if m.owner == owner {
                m.levels.clear();
            }
        }
    }
}

// OnRemove runs before the group's components disappear, including on despawn.
fn detach(
    trigger: Trigger<OnRemove, LodGroup>,
    mut groups: Query<(&mut BoundRenderers, &mut FadeSlot, &mut LodState)>,
    mut members: Query<&mut Member>,
    mut fades: ResMut<Fades>,
) {
    let owner = trigger.target();
    if let Ok((mut bound, mut slot, mut state)) = groups.get_mut(owner) {
        clear(owner, &mut bound, &mut members);
        fades.release(&mut slot);
        *state = LodState::Inactive;
    }
}

fn bind(
    mut commands: Commands,
    mut changed: Query<
        (Entity, Ref<LodGroup>, &mut BoundRenderers, &mut LodState),
        Changed<LodGroup>,
    >,
    renderers: Query<(Option<&Visibility>, Has<MeshMaterial3d<SceneMaterial>>)>,
    mut members: Query<&mut Member>,
) {
    // Release the old claims first so a renderer can move between groups in one frame.
    let mut claims = HashMap::<Entity, (Entity, Vec<usize>)>::default();
    for (owner, group, mut bound, mut state) in &mut changed {
        // Check the active indices before releasing their previous membership.
        // The sizes also catch a removed renderer that has already despawned.
        let unchanged = |i: usize| {
            let Some(level) = group.levels.get(i) else {
                return i == group.levels.len() && i == bound.level_sizes.len();
            };
            bound.level_sizes.get(i) == Some(&level.renderers.len())
                && level.renderers.iter().all(|&entity| {
                    members
                        .get(entity)
                        .is_ok_and(|m| m.owner == owner && m.levels.contains(&i))
                })
        };
        // A new or reinserted group has no previous binding to validate.
        // Keep its seed when one side was already on screen.
        let keep = group.is_added()
            || match *state {
                LodState::Inactive => true,
                LodState::Showing(i) => unchanged(i),
                LodState::Fading { fine, .. } => unchanged(fine) && unchanged(fine + 1),
            };
        if !keep {
            *state = LodState::Inactive;
        }
        clear(owner, &mut bound, &mut members);
        if !group.enabled {
            continue;
        }
        for (i, level) in group.levels.iter().enumerate() {
            bound.level_sizes.push(level.renderers.len());
            for &entity in &level.renderers {
                let (claimed, levels) = claims.entry(entity).or_insert_with(|| {
                    bound.entities.push(entity);
                    (owner, Vec::new())
                });
                if *claimed == owner {
                    levels.push(i);
                } else {
                    warn!("LOD renderer {entity:?} belongs to multiple groups");
                }
            }
        }
    }
    for (entity, (owner, levels)) in claims {
        if let Ok(mut m) = members.get_mut(entity) {
            if !m.levels.is_empty() && m.owner != owner {
                warn!("LOD renderer {entity:?} is already bound to {:?}", m.owner);
                continue;
            }
            m.owner = owner;
            m.levels = levels;
            continue;
        }
        let Ok((visibility, material)) = renderers.get(entity) else {
            warn!("LOD group {owner:?} refers to missing renderer {entity:?}");
            continue;
        };
        if !material {
            debug!("LOD group {owner:?} is waiting for a scene material on {entity:?}");
        }
        commands.entity(entity).try_insert(Member {
            owner,
            levels,
            original: visibility.copied().unwrap_or_default(),
            last_written: None,
            last_bits: 0,
        });
    }
}

#[derive(Default, PartialEq, Clone, Copy)]
enum View {
    #[default]
    Missing,
    Perspective(f32),
    Orthographic(f32),
}

#[derive(Component, Default)]
/// Cached selection shared with the read-only scene diagnostics.
pub struct Selection {
    view: View,
    margin: LodHysteresis,
    origin: Vec3,
    radius_squared: f32,
    target: usize,
}

impl Selection {
    /// Intended destination, including during a reversal.
    pub fn target(&self) -> usize {
        self.target
    }
}

const TAG_WRITES: DiagnosticPath = DiagnosticPath::const_new("lod/tag_writes");
const ENDPOINT_WRITES: DiagnosticPath = DiagnosticPath::const_new("lod/endpoint_writes");

fn select(
    settings: Res<LodSettings>,
    time: Res<Time<Real>>,
    isolated: Res<IsolatedView>,
    primary: Query<Entity, With<PrimaryCamera>>,
    cameras: Query<
        (
            &Camera,
            &Projection,
            &GlobalTransform,
            Option<&RenderLayers>,
        ),
        With<Camera3d>,
    >,
    mut groups: Query<(
        Entity,
        Ref<LodGroup>,
        Option<&LodHysteresis>,
        Ref<GlobalTransform>,
        Option<&RenderLayers>,
        &mut Selection,
        &mut LodState,
    )>,
) {
    let primary = primary.single().ok().and_then(|id| cameras.get(id).ok());
    for (entity, group, margin, root, layers, mut cache, mut state) in &mut groups {
        let margin = margin.copied().unwrap_or_default();
        if !group.enabled {
            state.set_if_neq(LodState::Inactive);
            continue;
        }
        let matches_layers = |(camera, _, _, mask): &(
            &Camera,
            &Projection,
            &GlobalTransform,
            Option<&RenderLayers>,
        )| {
            camera.is_active
                && layers
                    .unwrap_or_default()
                    .intersects(mask.unwrap_or_default())
        };
        let camera = |id| cameras.get(id).ok().filter(matches_layers);
        let active = group
            .camera
            .and_then(camera)
            .or_else(|| primary.filter(matches_layers));
        // an isolated view draws one entity of a scene: the groups it leaves out keep the level
        // the world showed, so none of them fades when it is back
        let held = active.is_none() && isolated.shown && cache.view != View::Missing;
        let (view, position) = match active {
            _ if held => (cache.view, cache.origin),
            Some((_, Projection::Perspective(p), transform, _))
                if transform.translation().is_finite() =>
            {
                (
                    View::Perspective(group.effective_fov(p.fov)),
                    transform.translation(),
                )
            }
            Some((_, Projection::Orthographic(p), _, _)) if p.area.height() > 0. => {
                (View::Orthographic(p.area.height()), Vec3::ZERO)
            }
            _ => (View::Missing, Vec3::ZERO),
        };
        if group.is_changed()
            || root.is_changed()
            || settings.is_changed()
            || state.is_added()
            || margin != cache.margin
            || view != cache.view
            || (position != cache.origin
                && position.distance_squared(cache.origin) >= cache.radius_squared)
        {
            if !group.valid(&settings) || !margin.valid() {
                if group.is_changed() || settings.is_changed() {
                    warn!("Invalid LOD settings on {entity:?}, showing the first level");
                }
                *cache = Selection {
                    view,
                    margin,
                    origin: position,
                    radius_squared: f32::INFINITY,
                    target: 0,
                };
                state.set_if_neq(LodState::Showing(0));
                continue;
            }
            let (height, radius) = active
                .and_then(|(_, projection, transform, _)| {
                    group.measure_with_hysteresis(&root, transform, projection, &settings, margin)
                })
                .unwrap_or((f32::MAX, f32::INFINITY));
            // Keep the intended destination during a fade, even if the other
            // level still has most of the pixels. A fresh view starts unbiased.
            let previous = (margin.0 > 0.
                && !group.is_changed()
                && cache.view != View::Missing
                && !matches!(*state, LodState::Inactive))
            .then_some(cache.target);
            *cache = Selection {
                // measured without a camera, so again once there is one
                view: if held { View::Missing } else { view },
                margin,
                origin: position,
                radius_squared: radius * radius,
                target: group.select_from(height, previous, margin),
            };
        } else if !matches!(*state, LodState::Fading { .. }) {
            continue;
        }
        let duration = group
            .fade_seconds
            .unwrap_or(settings.cross_fade_animation_duration);
        let next = if group.forced_level.is_some() || duration == 0. {
            LodState::Showing(cache.target)
        } else {
            state.advance(cache.target, time.delta_secs() / duration)
        };
        state.set_if_neq(next);
    }
}

impl Member {
    fn draw(&self, state: LodState, slot: &FadeSlot) -> (Visibility, u32) {
        let has = |level| self.levels.contains(&level);
        match state {
            LodState::Inactive => (self.original, 0),
            LodState::Showing(i) if has(i) => (self.original, 0),
            LodState::Showing(_) => (Visibility::Hidden, 0),
            LodState::Fading { fine, fine_weight } => match (has(fine), has(fine + 1)) {
                (true, true) => (self.original, 0),
                (false, false) => (Visibility::Hidden, 0),
                (a, _) => (
                    self.original,
                    slot.bits(fine_weight) | if a { 0 } else { COARSE },
                ),
            },
        }
    }
}

// Only visit draws for changed selections, changed membership and renderer lifecycle
// events. Keep the original visibility separate from our last override.
fn apply(
    mut commands: Commands,
    mut diagnostics: Diagnostics,
    changed: Query<(&BoundRenderers, Ref<FadeSlot>), Or<(Changed<LodState>, Changed<FadeSlot>)>>,
    groups: Query<(&LodState, &FadeSlot), With<LodGroup>>,
    mut removed: RemovedComponents<MeshMaterial3d<SceneMaterial>>,
    mut dirty: Local<HashSet<Entity>>,
    mut draws: ParamSet<(
        Query<
            Entity,
            (
                With<Member>,
                Or<(
                    Changed<Member>,
                    Changed<Visibility>,
                    Changed<MeshTag>,
                    Added<Mesh3d>,
                    Added<MeshMaterial3d<SceneMaterial>>,
                )>,
            ),
        >,
        Query<(
            &mut Member,
            Option<&mut Visibility>,
            Option<&mut MeshTag>,
            Option<&mut Mesh3d>,
            Has<MeshMaterial3d<SceneMaterial>>,
        )>,
    )>,
) {
    dirty.extend(draws.p0().iter());
    dirty.extend(removed.read());
    for (bound, slot) in &changed {
        if !slot.inline() && !slot.is_changed() {
            continue;
        }
        dirty.extend(bound.entities.iter().copied());
    }
    let (mut total, mut endpoints) = (0usize, 0usize);
    let mut draws = draws.p1();
    for entity in dirty.drain() {
        let Ok((mut member, visibility, tag, mut mesh, material)) = draws.get_mut(entity) else {
            continue;
        };
        let state = groups
            .get(member.owner)
            .ok()
            .filter(|_| !member.levels.is_empty());
        if state.is_none() {
            commands.entity(entity).try_remove::<Member>();
        }
        let Some(mut visibility) = visibility else {
            continue;
        };
        if member.last_written != Some(*visibility) {
            member.original = *visibility;
        }
        // A placeholder can be hidden before it has a scene material.
        let (visible, bits) = state.map_or((member.original, 0), |(state, slot)| {
            member.draw(*state, slot)
        });
        let bits = if material && mesh.is_some() { bits } else { 0 };
        visibility.set_if_neq(visible);
        if member.last_written != Some(visible) {
            member.last_written = Some(visible);
        }
        if let Some(mut tag) = tag {
            // A replacement material can use these bits for something else.
            // Clear only a fade we wrote and that is still present.
            if !material && (member.last_bits == 0 || tag.0 & (FADE | COARSE) != member.last_bits) {
                continue;
            }
            if member.last_bits != bits {
                member.last_bits = bits;
            }
            let old = tag.0;
            let next = (old & !(FADE | COARSE)) | bits;
            if tag.set_if_neq(MeshTag(next)) {
                total += 1;
                endpoints += usize::from((old & FADE == 0) != (next & FADE == 0));
                // Mesh extraction tracks Mesh3d changes.
                if let Some(mesh) = mesh.as_mut() {
                    mesh.set_changed();
                }
            }
        }
    }
    diagnostics.add_measurement(&TAG_WRITES, || total as f64);
    diagnostics.add_measurement(&ENDPOINT_WRITES, || endpoints as f64);
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::{lod::Lod, structs::ISOLATED_RENDERLAYER};
    use std::time::Duration;

    #[cfg(not(feature = "webgl2"))]
    #[test]
    fn repeated_material_setup_preserves_the_shared_tile() {
        let mut world = World::new();
        type Buffers = Assets<bevy::render::storage::ShaderStorageBuffer>;
        world.init_resource::<Buffers>();
        crate::init_lod_buffer(&mut world);
        let id = crate::lod_noise_buffer().id();
        world
            .resource_mut::<Buffers>()
            .get_mut(id)
            .unwrap()
            .data
            .as_mut()
            .unwrap()[4096] = 42;
        crate::init_lod_buffer(&mut world);
        let buffers = world.resource::<Buffers>();
        assert_eq!(buffers.len(), 1);
        assert_eq!(buffers.get(id).unwrap().data.as_ref().unwrap()[4096], 42);
    }

    #[cfg(not(feature = "webgl2"))]
    #[test]
    fn a_plaza_sized_fade_keeps_meshes_and_tags_stable() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        w.resource_mut::<Time<Real>>()
            .advance_by(Duration::from_secs_f64(1. / 60.));
        let camera = w
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(0., 0., 1.),
            ))
            .id();
        for _ in 0..500 {
            let [a, b] = std::array::from_fn(|_| {
                w.spawn((
                    Mesh3d::default(),
                    MeshMaterial3d::<SceneMaterial>::default(),
                    MeshTag(0),
                ))
                .id()
            });
            w.spawn(LodGroup::new(1., [Lod::new(0.5, [a]), Lod::new(0., [b])]));
        }
        app.update();
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation
            .z = 5.;
        app.update();
        let mut meshes = app.world_mut().query::<(Ref<Mesh3d>, Ref<MeshTag>)>();
        let ticks = |app: &App, meshes: &mut QueryState<(Ref<Mesh3d>, Ref<MeshTag>)>| {
            meshes
                .iter(app.world())
                .map(|(mesh, tag)| (mesh.last_changed(), tag.last_changed(), tag.0))
                .collect::<Vec<_>>()
        };
        let entry = ticks(&app, &mut meshes);
        assert_eq!(entry.len(), 1000);
        let endpoints = |app: &App| {
            let store = app.world().resource::<DiagnosticsStore>();
            let recent = store.get(&ENDPOINT_WRITES).unwrap();
            (recent.value(), recent.values().copied().fold(0., f64::max))
        };
        assert_eq!(endpoints(&app), (Some(1000.), 1000.));
        assert!(entry.iter().all(|(_, _, tag)| tag & FADE != 0));
        for _ in 0..29 {
            app.update();
            assert_eq!(entry, ticks(&app, &mut meshes));
            let store = app.world().resource::<DiagnosticsStore>();
            assert_eq!(store.get(&TAG_WRITES).unwrap().value(), Some(0.));
            assert_eq!(endpoints(&app), (Some(0.), 1000.));
        }
        app.update();
        app.update();
        assert!(ticks(&app, &mut meshes)
            .iter()
            .all(|(_, _, tag)| tag & FADE == 0));
        for _ in 0..bevy::diagnostic::DEFAULT_MAX_HISTORY_LENGTH {
            app.update();
        }
        assert_eq!(endpoints(&app), (Some(0.), 0.));
    }

    #[test]
    fn projection_changes_apply_before_visibility_without_the_scene_runner() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        let camera = w
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Projection::Orthographic(OrthographicProjection {
                    area: Rect::from_center_size(Vec2::ZERO, Vec2::splat(1.)),
                    ..OrthographicProjection::default_3d()
                }),
            ))
            .id();
        let fine = w.spawn(Visibility::Inherited).id();
        let mut group = LodGroup::new(1., [Lod::new(0.5, [fine]), Lod::new(0., [])]);
        group.fade_seconds = Some(0.);
        w.spawn(group);
        app.update();
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Inherited)
        );
        app.add_systems(
            PostUpdate,
            (
                (move |mut cameras: Query<&mut Projection>| {
                    let mut projection = cameras.get_mut(camera).unwrap();
                    let Projection::Orthographic(p) = &mut *projection else {
                        panic!()
                    };
                    p.area = Rect::from_center_size(Vec2::ZERO, Vec2::splat(4.));
                })
                .in_set(CameraUpdateSystem),
                (move |visibility: Query<&Visibility>| {
                    assert_eq!(*visibility.get(fine).unwrap(), Visibility::Hidden);
                })
                .in_set(VisibilitySystems::VisibilityPropagate),
            ),
        );
        app.update();
    }

    #[test]
    fn removing_a_visible_level_shows_the_survivor_immediately() {
        remove_coarse_level(false);
    }

    #[test]
    fn removing_a_level_mid_fade_shows_the_survivor_immediately() {
        remove_coarse_level(true);
    }

    fn editable_group() -> (App, Entity, [Entity; 3]) {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        w.resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(125));
        w.spawn((
            Camera3d::default(),
            PrimaryCamera::default(),
            Transform::from_xyz(0., 0., 8.),
        ));
        let meshes = std::array::from_fn(|_| {
            w.spawn((
                Mesh3d::default(),
                MeshMaterial3d::<SceneMaterial>::default(),
                MeshTag(0),
            ))
            .id()
        });
        let root = w.spawn_empty().id();
        (app, root, meshes)
    }

    fn remove_coarse_level(mid_fade: bool) {
        let (mut app, root, [fine, coarse, _]) = editable_group();
        app.world_mut().entity_mut(root).insert(LodGroup::new(
            1.,
            [Lod::new(0.5, [fine]), Lod::new(0., [coarse])],
        ));
        app.update();
        let state = |app: &App| *app.world().get::<LodState>(root).unwrap();
        assert_eq!(state(&app), LodState::Showing(1));
        if mid_fade {
            // Editing a cutoff keeps both levels, so this must animate.
            app.world_mut().get_mut::<LodGroup>(root).unwrap().levels[0]
                .screen_relative_transition_height = 0.05;
            app.update();
            app.update();
            assert_eq!(
                state(&app),
                LodState::Fading {
                    fine: 0,
                    fine_weight: 0.25
                }
            );
        }
        app.world_mut().despawn(coarse);
        app.world_mut().get_mut::<LodGroup>(root).unwrap().levels = vec![Lod::new(0., [fine])];
        app.update();
        assert_eq!(state(&app), LodState::Showing(0));
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Inherited)
        );
        assert_eq!(app.world().get::<MeshTag>(fine).unwrap().0, 0);
        assert!(app.world().get::<FadeSlot>(root).unwrap().inline());
    }

    #[test]
    fn appending_a_level_cannot_reveal_a_culled_group() {
        let (mut app, root, [a, b, c]) = editable_group();
        app.world_mut()
            .entity_mut(root)
            .insert(LodGroup::new(1., [Lod::new(0.5, [a]), Lod::new(0.25, [b])]));
        app.update();
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Showing(2))
        );
        app.world_mut()
            .get_mut::<LodGroup>(root)
            .unwrap()
            .levels
            .push(Lod::new(0.125, [c]));
        app.update();
        assert_eq!(app.world().get::<Visibility>(c), Some(&Visibility::Hidden));
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Showing(3))
        );
    }

    #[test]
    fn renumbering_a_draw_cannot_fade_from_its_replacement() {
        // At 8 m the group covers about 11% of the screen.
        for seed in [LodState::Inactive, LodState::Showing(1)] {
            // Insert before A, swap A and B, or replace A with C.
            for order in [[2, 0, 1].as_slice(), &[1, 0], &[2, 1]] {
                let (mut app, root, meshes) = editable_group();
                let [a, b, _] = meshes;
                let group = LodGroup::new(1., [Lod::new(0.05, [a]), Lod::new(0., [b])]);
                app.world_mut().entity_mut(root).insert((group, seed));
                // A is either settled or halfway through a fade from B.
                for _ in 0..3 {
                    app.update();
                }
                app.world_mut().get_mut::<LodGroup>(root).unwrap().levels = order
                    .iter()
                    .zip([0.5, 0.05, 0.])
                    .map(|(&i, cut)| Lod::new(cut, [meshes[i]]))
                    .collect();
                app.update();
                assert_eq!(
                    app.world().get::<LodState>(root),
                    Some(&LodState::Showing(1))
                );
                assert_eq!(
                    app.world().get::<Visibility>(meshes[order[0]]),
                    Some(&Visibility::Hidden)
                );
                assert_eq!(app.world().get::<MeshTag>(meshes[order[1]]).unwrap().0, 0);
            }
        }
    }

    #[test]
    fn appending_during_a_fade_from_cull_keeps_the_new_mesh_hidden() {
        let (mut app, root, [a, b, c]) = editable_group();
        app.world_mut()
            .entity_mut(root)
            .insert(LodGroup::new(1., [Lod::new(0., [a])]));
        app.update();
        // Reinsert with a seed at the culling index, then replace that index with C.
        let group = LodGroup::new(1., [Lod::new(0.5, [a]), Lod::new(0.05, [b])]);
        app.world_mut()
            .entity_mut(root)
            .remove::<LodGroup>()
            .insert((group, LodState::Showing(2)));
        app.update();
        assert_ne!(app.world().get::<MeshTag>(b).unwrap().0 & FADE, 0);
        app.world_mut()
            .get_mut::<LodGroup>(root)
            .unwrap()
            .levels
            .push(Lod::new(0., [c]));
        app.update();
        assert_eq!(app.world().get::<Visibility>(c), Some(&Visibility::Hidden));
        assert_eq!(app.world().get::<MeshTag>(b).unwrap().0, 0);
    }

    #[test]
    fn removing_part_of_an_active_level_settles_the_surviving_members() {
        let (mut app, root, [fine, removed, coarse]) = editable_group();
        let group = LodGroup::new(1., [Lod::new(0.5, [fine, removed]), Lod::new(0., [coarse])]);
        app.world_mut()
            .entity_mut(root)
            .insert((group, LodState::Showing(0)));
        app.update();
        app.update();
        assert_ne!(app.world().get::<MeshTag>(fine).unwrap().0 & FADE, 0);
        app.world_mut().despawn(removed);
        app.world_mut().get_mut::<LodGroup>(root).unwrap().levels[0]
            .renderers
            .pop();
        app.update();
        let world = app.world();
        assert_eq!(world.get::<LodState>(root), Some(&LodState::Showing(1)));
        assert_eq!(world.get::<Visibility>(fine), Some(&Visibility::Hidden));
        assert_eq!(
            world.get::<Visibility>(coarse),
            Some(&Visibility::Inherited)
        );
        assert_eq!(world.get::<MeshTag>(coarse).unwrap().0, 0);
        assert!(world.get::<FadeSlot>(root).unwrap().inline());
    }

    #[test]
    fn editing_an_unrelated_level_preserves_a_seeded_fade() {
        let (mut app, root, [a, b, c]) = editable_group();
        let group = LodGroup::new(
            1.,
            [Lod::new(0.5, [a]), Lod::new(0.05, [b]), Lod::new(0., [c])],
        );
        app.world_mut()
            .entity_mut(root)
            .insert((group, LodState::Showing(0)));
        app.update();
        app.world_mut()
            .get_mut::<LodGroup>(root)
            .unwrap()
            .levels
            .pop();
        app.update();
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Fading {
                fine: 0,
                fine_weight: 0.75
            })
        );
    }

    #[test]
    fn restoring_an_old_mesh_tag_cannot_revive_a_released_fade() {
        let (mut app, root, [a, b, _]) = editable_group();
        let group = LodGroup::new(1., [Lod::new(0.5, [a]), Lod::new(0., [b])]);
        app.world_mut()
            .entity_mut(root)
            .insert((group, LodState::Showing(0)));
        app.update();
        let saved = app.world().get::<MeshTag>(b).unwrap().0;
        assert_ne!(saved & FADE, 0);
        for _ in 0..6 {
            app.update();
        }
        app.world_mut().get_mut::<MeshTag>(b).unwrap().0 = saved | 7;
        app.update();
        assert_eq!(app.world().get::<MeshTag>(b).unwrap().0, 7);
    }

    #[test]
    fn movement_filter_preserves_crossings_and_removal_resets_the_group() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        let camera = w
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(0., 0., 1.),
            ))
            .id();
        let group = LodGroup::new(1., [Lod::new(0.5, []), Lod::new(0., [])]);
        let root = w.spawn(group.clone()).id();
        let other = w.spawn(RenderLayers::layer(4)).id();
        app.update();
        let move_to = |app: &mut App, z| {
            app.world_mut()
                .get_mut::<Transform>(camera)
                .unwrap()
                .translation
                .z = z;
            app.update();
        };
        let origin = |app: &App| app.world().get::<Selection>(root).unwrap().origin.z;
        app.world_mut().entity_mut(other).remove::<RenderLayers>();
        move_to(&mut app, 1.5);
        assert_eq!(origin(&app), 1.);
        move_to(&mut app, 1.733);
        assert_eq!(origin(&app), 1.733);
        assert!(matches!(
            app.world().get::<LodState>(root),
            Some(LodState::Fading { .. })
        ));
        app.world_mut().entity_mut(root).remove::<LodGroup>();
        assert_eq!(app.world().get::<LodState>(root), Some(&LodState::Inactive));
        assert!(app.world().get::<FadeSlot>(root).unwrap().inline());
        app.world_mut().entity_mut(root).insert(group);
        app.update();
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Showing(1))
        );
        move_to(&mut app, 1.732);
        assert!(matches!(
            app.world().get::<LodState>(root),
            Some(LodState::Fading { .. })
        ));
    }

    #[test]
    fn adding_another_group_keeps_existing_members_unchanged() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let add_group = |world: &mut World| {
            let renderer = world.spawn(Visibility::Inherited).id();
            world.spawn(LodGroup::new(1., [Lod::new(0., [renderer])]));
            renderer
        };
        let first = add_group(app.world_mut());
        app.update();
        let tick = |app: &App| {
            app.world()
                .entity(first)
                .get_ref::<Member>()
                .unwrap()
                .last_changed()
        };
        let before = tick(&app);
        add_group(app.world_mut());
        app.update();
        assert_eq!(before, tick(&app));
    }

    #[test]
    fn despawn_can_win_the_same_command_flush() {
        let mut world = World::new();
        world.init_resource::<DiagnosticsStore>();
        world.register_required_components::<LodGroup, BoundRenderers>();
        let old = world
            .spawn((
                Visibility::Hidden,
                Member {
                    owner: Entity::PLACEHOLDER,
                    levels: vec![0],
                    original: Visibility::Visible,
                    last_written: Some(Visibility::Hidden),
                    last_bits: 0,
                },
            ))
            .id();
        let new = world.spawn(Visibility::Visible).id();
        world.spawn(LodGroup::new(1., [Lod::new(0., [new])]));
        // Flush a scene unload ahead of deferred membership insertion and removal.
        let unload = move |mut commands: Commands| {
            commands.entity(old).despawn();
            commands.entity(new).despawn();
        };
        let mut schedule = Schedule::default();
        schedule.add_systems((unload, bind, apply).chain_ignore_deferred());
        schedule.run(&mut world);
        assert!(world.get_entity(old).is_err() && world.get_entity(new).is_err());
    }

    #[test]
    fn late_material_and_removal_restore_visibility() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        let placeholder = MeshTag(42 << 16);
        let renderer = w
            .spawn((Mesh3d::default(), Visibility::Visible, placeholder))
            .id();
        let fine = w
            .spawn((
                Mesh3d::default(),
                MeshMaterial3d::<SceneMaterial>::default(),
                MeshTag(0),
            ))
            .id();
        let mut group = LodGroup::new(1., [Lod::new(0.5, [fine]), Lod::new(0., [renderer])]);
        group.fade_seconds = Some(0.);
        let root = w.spawn(group).id();
        let player = w
            .spawn((
                PrimaryCamera::default(),
                Camera3d::default(),
                Transform::from_xyz(0., 0., 1.),
            ))
            .id();
        app.update();
        let visibility = |app: &App| *app.world().get::<Visibility>(renderer).unwrap();
        assert_eq!(app.world().get::<MeshTag>(renderer).unwrap().0, 42 << 16);
        assert_eq!(visibility(&app), Visibility::Hidden);
        app.world_mut()
            .entity_mut(renderer)
            .insert((MeshMaterial3d::<SceneMaterial>::default(), MeshTag(0)));
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);
        app.world_mut()
            .entity_mut(renderer)
            .remove::<(MeshMaterial3d<SceneMaterial>, MeshTag)>();
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);
        app.world_mut().get_mut::<LodGroup>(root).unwrap().enabled = false;
        app.update();
        assert_eq!(visibility(&app), Visibility::Visible);
        app.world_mut().get_mut::<LodGroup>(root).unwrap().enabled = true;
        app.world_mut()
            .entity_mut(renderer)
            .insert((MeshMaterial3d::<SceneMaterial>::default(), MeshTag(0)));
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);
        *app.world_mut().get_mut::<Visibility>(renderer).unwrap() = Visibility::Inherited;
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);
        app.world_mut()
            .get_mut::<Transform>(player)
            .unwrap()
            .translation
            .z = 10.;
        app.update();
        assert_eq!(visibility(&app), Visibility::Inherited);
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Showing(1))
        );
        app.world_mut().get_mut::<LodGroup>(root).unwrap().bias = Some(f32::NAN);
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);
        assert_eq!(
            app.world().get::<LodState>(root),
            Some(&LodState::Showing(0))
        );
        app.world_mut().entity_mut(renderer).remove::<MeshTag>();
        app.world_mut().despawn(root);
        app.update();
        assert_eq!(visibility(&app), Visibility::Inherited);
        assert!(!app.world().entity(renderer).contains::<Member>());
    }

    #[test]
    fn only_the_player_or_an_explicit_camera_selects_detail() {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, LodPlugin))
            .init_resource::<Time<Real>>();
        let w = app.world_mut();
        w.spawn((
            PrimaryCamera::default(),
            Camera3d::default(),
            Transform::from_xyz(0., 0., 10.),
        ));
        let texture = w
            .spawn((Camera3d::default(), Transform::from_xyz(0., 0., 1.)))
            .id();
        let mut group = LodGroup::new(1., [Lod::new(0.5, []), Lod::new(0., [])]);
        group.fade_seconds = Some(0.);
        let root = w.spawn(group).id();
        let state = |app: &App| *app.world().get::<LodState>(root).unwrap();
        app.update();
        assert_eq!(state(&app), LodState::Showing(1));
        app.world_mut().get_mut::<LodGroup>(root).unwrap().camera = Some(texture);
        app.update();
        assert_eq!(state(&app), LodState::Showing(0));
        app.world_mut().despawn(texture);
        app.update();
        assert_eq!(state(&app), LodState::Showing(1));
    }

    #[test]
    fn a_group_out_of_an_isolated_view_keeps_its_level() {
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
                PrimaryCamera::default(),
                RenderLayers::default(),
                Transform::from_xyz(0., 0., 10.),
            ))
            .id();
        let group = |root: Vec3| {
            let mut group = LodGroup::new(1., [Lod::new(0.5, []), Lod::new(0., [])]);
            group.fade_seconds = Some(0.25);
            (group, Transform::from_translation(root))
        };
        let [out, moved, shown] = std::array::from_fn(|_| world.spawn(group(Vec3::ZERO)).id());
        let state = |app: &App, group| *app.world().get::<LodState>(group).unwrap();
        let look = |app: &mut App, shown: bool, z: f32| {
            app.world_mut().resource_mut::<IsolatedView>().shown = shown;
            let layers = if shown {
                ISOLATED_RENDERLAYER
            } else {
                RenderLayers::default()
            };
            let mut camera = app.world_mut().entity_mut(camera);
            camera.insert((layers, Transform::from_xyz(0., 0., z)));
            app.update();
        };
        app.update();
        app.world_mut()
            .entity_mut(shown)
            .insert(RenderLayers::default().union(&ISOLATED_RENDERLAYER));

        // close up, only the group in view changes its level
        look(&mut app, true, 1.);
        assert_eq!(state(&app, out), LodState::Showing(1));
        assert!(matches!(state(&app, shown), LodState::Fading { .. }));
        // one that changes without a camera is measured again when it has one
        app.world_mut()
            .entity_mut(moved)
            .insert(Transform::from_xyz(0., 0., -1.));
        app.update();
        app.update();
        app.update();
        assert_eq!(state(&app, moved), LodState::Showing(0));

        look(&mut app, false, 10.);
        assert_eq!(state(&app, out), LodState::Showing(1));
        app.update();
        app.update();
        assert_eq!(state(&app, moved), LodState::Showing(1));
    }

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
        world.entity_mut(near).insert(PrimaryCamera::default());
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
        app.world_mut().entity_mut(near).remove::<PrimaryCamera>();
        app.world_mut()
            .entity_mut(far)
            .insert(PrimaryCamera::default());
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
                PrimaryCamera::default(),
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
        world.get_mut::<LodGroup>(group).unwrap().reference_fov = None;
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
        let bits = app.world().get::<FadeSlot>(group).unwrap().bits(0.75);
        assert_eq!(draw(&app, a).1, tag | bits);
        assert_eq!(draw(&app, b).1, tag | bits | COARSE);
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
        app.world_mut()
            .entity_mut(c)
            .remove::<MeshMaterial3d<SceneMaterial>>();
        app.world_mut().entity_mut(group).remove::<LodGroup>();
        app.update();
        for e in [a, b, c, shared] {
            assert_eq!(draw(&app, e), (Visibility::Inherited, tag));
            assert!(!app.world().entity(e).contains::<Member>());
        }
    }
}

#[cfg(test)]
mod gpu;
