//! Scene-side plugin: turns each `PbParticleSystem` into a renderer child entity holding the
//! particle buffer, its material and the CPU spawner. Value changes update the emitter in
//! place so live particles survive; removing the component purges them.

mod config;
mod debug_panel;
mod material;
mod simulate;

use bevy::{
    pbr::MaterialPlugin,
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::{
        mesh::{Indices, MeshTag, PrimitiveTopology},
        primitives::Aabb,
        render_asset::RenderAssetUsages,
        render_resource::BufferUsages,
        storage::ShaderStorageBuffer,
        view::NoFrustumCulling,
    },
    transform::TransformSystem,
};
use common::{debug_panic, structs::PrimaryUser};
use dcl_component::{
    proto_components::{
        common::texture_union::Tex,
        sdk::components::{pb_particle_system::PlaybackState, PbParticleSystem},
    },
    ComponentPosition, SceneComponentId,
};
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::{material::TextureResolver, AddCrdtInterfaceExt},
    ContainerEntity, ContainingScene,
};

use crate::ParticleSystem;
use config::{
    features, EmitterConfig, ParticleRing, SimParams, Spawn, Spawner, MAX_CAPACITY, PARTICLE_SIZE,
};
use material::ParticleMaterial;
use simulate::ParticleSimulatePlugin;

/// Prewarm simulates one lifetime in steps of this many seconds.
const PREWARM_STEP: f32 = 1. / 30.;
const MAX_PREWARM_STEPS: usize = 300;
/// Smallest quad mesh handed to a live emitter; buckets double from here.
const MIN_MESH_QUADS: u32 = 16;

pub struct ParticleSystemPlugin;

impl Plugin for ParticleSystemPlugin {
    fn build(&self, app: &mut App) {
        crate::embed_shaders(app);

        app.add_plugins((
            MaterialPlugin::<ParticleMaterial> {
                prepass_enabled: false,
                shadows_enabled: false,
                ..default()
            },
            ParticleSimulatePlugin,
        ));

        app.init_resource::<ActiveScenes>();
        app.init_resource::<ParticleMeshes>();
        app.add_plugins(debug_panel::ParticleDebugPanelPlugin);

        app.add_crdt_lww_component::<PbParticleSystem, ParticleSystem>(
            SceneComponentId::PARTICLE_SYSTEM,
            ComponentPosition::EntityOnly,
        );

        app.add_systems(Update, (collect_active_scenes, sync_emitters));
        app.add_systems(
            PostUpdate,
            tick_emitters.after(TransformSystem::TransformPropagate),
        );

        app.add_observer(particle_system_on_remove);
    }
}

#[derive(Default, Resource, Deref, DerefMut)]
struct ActiveScenes(HashSet<Entity>);

#[derive(Component)]
#[relationship(relationship_target = ParticleRenderers)]
struct ParticleRendererOf(Entity);

#[derive(Component)]
#[relationship_target(relationship = ParticleRendererOf)]
struct ParticleRenderers(Vec<Entity>);

/// The live state of one particle system, on its renderer child entity.
#[derive(Component)]
pub struct ParticleEmitter {
    pub buffer: Handle<ShaderStorageBuffer>,
    pub capacity: u32,
    pub features: u32,
    pub config: EmitterConfig,
    /// simulation steps to run this frame, rebuilt by `tick_emitters`
    pub steps: Vec<SimParams>,
    spawner: Spawner,
    ring: ParticleRing,
    scene_root: Entity,
    material: Handle<ParticleMaterial>,
    pending_prewarm: bool,
    /// where the emitter was at the last step that emitted, while it keeps emitting
    emitted_from: Option<Vec3>,
}

/// Quad meshes by quad count; position.xy is the quad corner, position.z the quad index.
#[derive(Default, Resource)]
struct ParticleMeshes(HashMap<u32, Handle<Mesh>>);

impl ParticleMeshes {
    fn get(&mut self, quads: u32, meshes: &mut Assets<Mesh>) -> Handle<Mesh> {
        self.0
            .entry(quads)
            .or_insert_with(|| {
                let mut positions = Vec::with_capacity(quads as usize * 4);
                let mut indices = Vec::with_capacity(quads as usize * 6);
                for index in 0..quads {
                    let z = index as f32;
                    positions.extend([
                        [-0.5, -0.5, z],
                        [0.5, -0.5, z],
                        [0.5, 0.5, z],
                        [-0.5, 0.5, z],
                    ]);
                    let base = index * 4;
                    indices.extend([base, base + 1, base + 2, base, base + 2, base + 3]);
                }
                meshes.add(
                    Mesh::new(
                        PrimitiveTopology::TriangleList,
                        RenderAssetUsages::RENDER_WORLD,
                    )
                    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, positions)
                    .with_inserted_indices(Indices::U32(indices)),
                )
            })
            .clone()
    }
}

/// The mesh bucket for `alive` particles: the next power of two, at least
/// `MIN_MESH_QUADS`, at most the capacity.
fn mesh_quads(alive: u32, capacity: u32) -> u32 {
    alive
        .next_power_of_two()
        .max(MIN_MESH_QUADS)
        .min(capacity)
        .max(1)
}

fn particle_buffer(capacity: u32) -> ShaderStorageBuffer {
    let size = PARTICLE_SIZE * capacity as u64;
    // zeroed = every slot dead
    let mut buffer =
        ShaderStorageBuffer::new(&vec![0; size as usize], RenderAssetUsages::RENDER_WORLD);
    buffer.buffer_description.label = Some("particles");
    buffer.buffer_description.usage = BufferUsages::STORAGE | BufferUsages::COPY_DST;
    buffer
}

/// Local-space emitters get an analytic bound for frustum culling; world-space particles
/// don't follow the transform, so those emitters are never culled.
fn apply_bounds(entity: &mut EntityCommands, config: &EmitterConfig) {
    if config.features & features::WORLD_SPACE != 0 {
        entity.remove::<Aabb>().insert(NoFrustumCulling);
    } else {
        let radius = config.bound_radius();
        entity
            .remove::<NoFrustumCulling>()
            .insert(Aabb::from_min_max(
                Vec3::splat(-radius),
                Vec3::splat(radius),
            ));
    }
}

fn collect_active_scenes(
    primary_user: Single<Entity, With<PrimaryUser>>,
    mut active_scenes: ResMut<ActiveScenes>,
    containing_scene: ContainingScene,
) {
    let player_in = containing_scene.get(*primary_user);
    if **active_scenes != player_in {
        **active_scenes = player_in;
    }
}

/// Create or update the renderer child for every new or changed `ParticleSystem`.
fn sync_emitters(
    mut commands: Commands,
    particle_systems: Query<
        (
            Entity,
            &ParticleSystem,
            Option<&ContainerEntity>,
            Option<&ParticleRenderers>,
        ),
        Changed<ParticleSystem>,
    >,
    renderer_scene_contexts: Query<&RendererSceneContext>,
    mut emitters: Query<&mut ParticleEmitter>,
    mut buffers: ResMut<Assets<ShaderStorageBuffer>>,
    mut materials: ResMut<Assets<ParticleMaterial>>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut particle_meshes: ResMut<ParticleMeshes>,
    mut texture_resolver: TextureResolver,
) {
    for (entity, particle_system, maybe_container_entity, maybe_renderers) in &particle_systems {
        let Some(container_entity) = maybe_container_entity else {
            debug_panic!("Particle system does not have ContainerEntity.");
        };
        let Ok(renderer_scene_context) = renderer_scene_contexts.get(container_entity.root) else {
            debug_panic!("Particle system is not contained in a valid scene.");
        };

        let mut config = EmitterConfig::from_proto(particle_system);
        let texture = particle_system.texture.as_ref().and_then(|texture| {
            texture_resolver
                .resolve_texture(renderer_scene_context, &Tex::Texture(texture.clone()))
                .inspect_err(|err| {
                    error!("Could not resolve particle system texture due to '{err:?}'.")
                })
                .ok()
                .map(|resolved| resolved.image)
        });
        if texture.is_some() {
            config.features |= features::TEXTURE;
        }

        let existing = maybe_renderers
            .and_then(|renderers| renderers.collection().first().copied())
            .and_then(|child| emitters.get_mut(child).ok().map(|emitter| (child, emitter)));

        match existing {
            Some((child, mut emitter)) => {
                debug!(
                    "particle emitter {child} updated: features {:#x}",
                    config.features
                );
                // modify in place: live particles survive value changes; the buffer only
                // grows, so lowering max_particles keeps the old limit
                let capacity = config
                    .max_particles
                    .clamp(1, MAX_CAPACITY)
                    .max(emitter.capacity);
                if capacity != emitter.capacity {
                    emitter.buffer = buffers.add(particle_buffer(capacity));
                    emitter.capacity = capacity;
                    emitter.ring.reset();
                }

                let was = emitter.config.playback;
                if config.playback == PlaybackState::PsStopped && was != PlaybackState::PsStopped {
                    emitter.ring.reset();
                }
                if config.playback != PlaybackState::PsStopped && was == PlaybackState::PsStopped {
                    let spawner_config = config.clone();
                    emitter.spawner.reset(&spawner_config);
                    emitter.pending_prewarm = config.prewarm && config.looping;
                }
                emitter.spawner.sync_bursts(&config);

                config.render.capacity = capacity;
                if let Some(material) = materials.get_mut(&emitter.material) {
                    material.params = config.render;
                    material.particles = emitter.buffer.clone();
                    material.texture = texture;
                    material.features = config.features;
                    material.alpha_mode = config.alpha_mode;
                }
                apply_bounds(&mut commands.entity(child), &config);
                emitter.features = config.features;
                emitter.config = config;
            }
            None => {
                let capacity = config.max_particles.clamp(1, MAX_CAPACITY);
                config.render.capacity = capacity;
                let buffer = buffers.add(particle_buffer(capacity));
                let material = materials.add(ParticleMaterial {
                    params: config.render,
                    particles: buffer.clone(),
                    texture,
                    features: config.features,
                    alpha_mode: config.alpha_mode,
                });
                let spawner = Spawner::new(&config);
                let pending_prewarm = config.prewarm && config.looping;
                debug!(
                    "particle emitter for {entity} created: features {:#x}, capacity {capacity}, rate {}, playback {:?}, bursts {}",
                    config.features, config.rate, config.playback, config.bursts.len()
                );
                let mut child = commands.spawn((
                    ChildOf(entity),
                    ParticleRendererOf(entity),
                    Transform::default(),
                    Visibility::Hidden,
                    Mesh3d(particle_meshes.get(mesh_quads(0, capacity), &mut meshes)),
                    MeshMaterial3d(material.clone()),
                    MeshTag(0),
                ));
                apply_bounds(&mut child, &config);
                child.insert(ParticleEmitter {
                    buffer,
                    capacity,
                    features: config.features,
                    config,
                    steps: Vec::new(),
                    spawner,
                    ring: ParticleRing::default(),
                    scene_root: container_entity.root,
                    material,
                    pending_prewarm,
                    emitted_from: None,
                });
            }
        }
    }
}

fn particle_system_on_remove(
    trigger: Trigger<OnRemove, ParticleSystem>,
    mut commands: Commands,
    renderers: Query<&ParticleRenderers>,
) {
    if let Ok(renderers) = renderers.get(trigger.target()) {
        for renderer in renderers.collection() {
            commands.entity(*renderer).try_despawn();
        }
    }
}

/// Build this frame's simulation steps: the spawner decides how many particles to emit,
/// the ring tracks which slots are live, the shader does the rest. The live range goes to
/// the vertex shader through the mesh tag, and the mesh is sized to the live count.
fn tick_emitters(
    time: Res<Time>,
    active_scenes: Res<ActiveScenes>,
    mut particle_meshes: ResMut<ParticleMeshes>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut emitters: Query<(
        &mut ParticleEmitter,
        &GlobalTransform,
        &mut MeshTag,
        &mut Mesh3d,
        &mut Visibility,
    )>,
) {
    let dt = time.delta_secs();
    for (mut emitter, transform, mut tag, mut mesh, mut visibility) in &mut emitters {
        let ParticleEmitter {
            capacity,
            config,
            steps,
            spawner,
            ring,
            scene_root,
            pending_prewarm,
            emitted_from,
            ..
        } = &mut *emitter;
        steps.clear();

        let playing = config.playback == PlaybackState::PsPlaying;
        let emitting = playing && config.active && active_scenes.contains(scene_root);

        let (_, rotation, _) = transform.to_scale_rotation_translation();
        let mut params = config.sim;
        params.emitter_transform = transform.compute_matrix();
        params.emitter_rotation = Vec4::from(rotation);
        params.emitter_inv_rotation = Vec4::from(rotation.inverse());
        params.capacity = *capacity;

        // the way the emitter came since the step before, for the particles its rate spawns on
        // the way; an emitter that starts emitting here has no way to leave them on
        let translation = transform.translation();
        let travel = match (emitting, emitted_from.take()) {
            (true, Some(from)) => translation - from,
            _ => Vec3::ZERO,
        };
        if emitting {
            *emitted_from = Some(translation);
        }

        let mut push = |dt: f32, spawn: Spawn, travel: Vec3| {
            let (first, alive, spawned) =
                ring.step(dt, spawn.count, config.sim.lifetime, *capacity);
            steps.push(SimParams {
                dt,
                seed: rand::random(),
                first_slot: first,
                slot_count: alive,
                spawn_count: spawned,
                emitter_travel: travel,
                spread_first: spawn.first,
                spread_step: spawn.step,
                // over capacity the ring drops the newest
                spread_count: spawn.rate_count.min(spawned),
                ..params
            });
        };

        if *pending_prewarm && emitting {
            *pending_prewarm = false;
            let count =
                ((config.sim.lifetime / PREWARM_STEP).ceil() as usize).clamp(1, MAX_PREWARM_STEPS);
            let step = config.sim.lifetime / count as f32;
            for _ in 0..count {
                // prewarmed particles are as if emitted where the emitter is now
                push(step, spawner.tick(step, config), Vec3::ZERO);
            }
        }

        if playing {
            let spawn = if emitting {
                spawner.tick(dt, config)
            } else {
                Spawn::default()
            };
            push(dt, spawn, travel);
        }

        let alive = ring.alive();
        let new_tag = ring.first(*capacity) | (alive << 16);
        if tag.0 != new_tag {
            tag.0 = new_tag;
            // bevy's mesh extraction doesn't watch MeshTag (0.16); Mesh3d is on its list
            mesh.set_changed();
        }
        let new_visibility = if alive == 0 {
            Visibility::Hidden
        } else {
            Visibility::Inherited
        };
        if *visibility != new_visibility {
            *visibility = new_visibility;
        }
        if alive > 0 {
            let quads = mesh_quads(alive, *capacity);
            let handle = particle_meshes.get(quads, &mut meshes);
            if mesh.0 != handle {
                mesh.0 = handle;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use dcl_component::proto_components::sdk::components::pb_particle_system::SimulationSpace;

    use super::*;

    const RATE: f32 = 140.;
    const SPEED: f32 = 15.;

    fn app_with_emitter(particle_system: PbParticleSystem) -> (App, Entity) {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<ActiveScenes>()
            .init_resource::<ParticleMeshes>()
            .init_resource::<Assets<Mesh>>()
            .add_systems(Update, tick_emitters);
        let scene_root = app.world_mut().spawn_empty().id();
        app.world_mut()
            .resource_mut::<ActiveScenes>()
            .insert(scene_root);
        let config = EmitterConfig::from_proto(&particle_system);
        let capacity = config.max_particles;
        let emitter = app
            .world_mut()
            .spawn((
                ParticleEmitter {
                    buffer: Handle::default(),
                    capacity,
                    features: config.features,
                    spawner: Spawner::new(&config),
                    config,
                    steps: Vec::new(),
                    ring: ParticleRing::default(),
                    scene_root,
                    material: Handle::default(),
                    pending_prewarm: false,
                    emitted_from: None,
                },
                GlobalTransform::default(),
                MeshTag(0),
                Mesh3d::default(),
                Visibility::Hidden,
            ))
            .id();
        (app, emitter)
    }

    fn trail() -> PbParticleSystem {
        PbParticleSystem {
            rate: Some(RATE),
            lifetime: Some(0.35),
            max_particles: Some(1000),
            simulation_space: Some(SimulationSpace::PssWorld as i32),
            ..Default::default()
        }
    }

    /// One frame of `dt` seconds with the emitter at `x`; returns its step.
    fn frame(app: &mut App, emitter: Entity, dt: f32, x: f32) -> SimParams {
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(dt));
        *app.world_mut().get_mut::<GlobalTransform>(emitter).unwrap() =
            GlobalTransform::from_translation(Vec3::new(x, 0., 0.));
        app.update();
        let steps = &app.world().get::<ParticleEmitter>(emitter).unwrap().steps;
        assert_eq!(steps.len(), 1);
        steps[0]
    }

    /// Where the simulation shader starts each particle of a step, along x (`spawn` in
    /// simulate.wgsl, for a particle with no speed).
    fn spawned_at(step: &SimParams) -> Vec<f32> {
        let emitter = step.emitter_transform.w_axis.x;
        (0..step.spawn_count)
            .map(|n| {
                let left = if n >= step.spread_count {
                    0.
                } else {
                    1. - (step.spread_first + n as f32 * step.spread_step).clamp(0., 1.)
                };
                emitter - step.emitter_travel.x * left
            })
            .collect()
    }

    #[test]
    fn a_moving_emitter_leaves_its_particles_evenly_along_its_path() {
        let (mut app, emitter) = app_with_emitter(trail());
        let mut x = 0.;
        let mut positions = Vec::new();
        // the first frame starts the emission; uneven frames after it
        for dt in [0.016, 0.017, 0.033, 0.009, 0.016, 0.05, 0.0167, 0.02] {
            x += SPEED * dt;
            positions.extend(spawned_at(&frame(&mut app, emitter, dt, x)));
        }
        assert!(positions.len() >= 20, "{} particles", positions.len());
        // from the second frame on, neighbours are one particle's travel apart, across frames too
        let first_frame = (RATE * 0.016) as usize;
        for pair in positions[first_frame..].windows(2) {
            let gap = pair[1] - pair[0];
            assert!((gap - SPEED / RATE).abs() < 2e-3, "gap {gap}");
        }
        // and none is ahead of the emitter
        assert!(positions.iter().all(|position| *position <= x + 1e-4));
    }

    #[test]
    fn an_emitter_that_starts_emitting_leaves_no_trail_to_where_it_was() {
        let mut particle_system = trail();
        particle_system.active = Some(false);
        let (mut app, emitter) = app_with_emitter(particle_system);
        frame(&mut app, emitter, 0.016, 0.);
        // moved 30 m while off, and switched on there
        app.world_mut()
            .get_mut::<ParticleEmitter>(emitter)
            .unwrap()
            .config
            .active = true;
        let step = frame(&mut app, emitter, 0.016, 30.);
        assert!(step.spawn_count > 0);
        assert!(spawned_at(&step).iter().all(|position| *position == 30.));
        // switched off and on again later, it does not reach back to where it last emitted
        app.world_mut()
            .get_mut::<ParticleEmitter>(emitter)
            .unwrap()
            .config
            .active = false;
        frame(&mut app, emitter, 0.016, 60.);
        app.world_mut()
            .get_mut::<ParticleEmitter>(emitter)
            .unwrap()
            .config
            .active = true;
        let step = frame(&mut app, emitter, 0.016, 60.);
        assert!(spawned_at(&step).iter().all(|position| *position == 60.));
    }

    #[test]
    fn particles_dropped_over_capacity_are_not_spread() {
        let mut particle_system = trail();
        particle_system.max_particles = Some(3);
        let (mut app, emitter) = app_with_emitter(particle_system);
        frame(&mut app, emitter, 0.016, 0.);
        // the second frame owes 4 particles to a ring with 1 slot free
        let step = frame(&mut app, emitter, 0.03, 0.45);
        assert_eq!((step.spawn_count, step.spread_count), (1, 1));
    }
}
