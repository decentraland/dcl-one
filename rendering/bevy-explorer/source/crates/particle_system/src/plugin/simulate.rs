//! Render-world side: one compute dispatch per emitter per step, before the cameras draw.

use bevy::{
    platform::collections::HashMap,
    prelude::*,
    render::{
        extract_component::{ExtractComponent, ExtractComponentPlugin},
        graph::CameraDriverLabel,
        render_asset::RenderAssets,
        render_graph::{self, RenderGraph, RenderLabel},
        render_resource::{
            binding_types::{storage_buffer_sized, uniform_buffer},
            BindGroup, BindGroupEntries, BindGroupLayout, BindGroupLayoutEntries, BufferId,
            CachedComputePipelineId, ComputePassDescriptor, ComputePipelineDescriptor,
            DynamicUniformBuffer, PipelineCache, ShaderStages, ShaderType,
            SpecializedComputePipeline, SpecializedComputePipelines,
        },
        renderer::{RenderContext, RenderDevice, RenderQueue},
        storage::{GpuShaderStorageBuffer, ShaderStorageBuffer},
        Render, RenderApp, RenderSet,
    },
};

use super::{
    config::{features, shader_defs, SimParams, WORKGROUP_SIZE},
    ParticleEmitter,
};

pub struct ParticleSimulatePlugin;

impl Plugin for ParticleSimulatePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(ExtractComponentPlugin::<ParticleEmitter>::default());
    }

    fn finish(&self, app: &mut App) {
        let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
            return;
        };
        render_app
            .init_resource::<ParticleSimPipeline>()
            .init_resource::<SpecializedComputePipelines<ParticleSimPipeline>>()
            .init_resource::<ParticleSimBatches>()
            .add_systems(
                Render,
                prepare_particle_sims.in_set(RenderSet::PrepareBindGroups),
            );

        let mut render_graph = render_app.world_mut().resource_mut::<RenderGraph>();
        render_graph.add_node(ParticleSimLabel, ParticleSimNode);
        render_graph.add_node_edge(ParticleSimLabel, CameraDriverLabel);
    }
}

/// What the render world needs from an emitter: its buffer and this frame's steps.
#[derive(Component, Clone)]
pub struct ExtractedEmitter {
    pub buffer: Handle<ShaderStorageBuffer>,
    pub features: u32,
    pub capacity: u32,
    pub steps: Vec<SimParams>,
}

impl ExtractComponent for ParticleEmitter {
    type QueryData = &'static ParticleEmitter;
    type QueryFilter = ();
    type Out = ExtractedEmitter;

    fn extract_component(emitter: &ParticleEmitter) -> Option<ExtractedEmitter> {
        if emitter.steps.is_empty() {
            return None;
        }
        Some(ExtractedEmitter {
            buffer: emitter.buffer.clone(),
            features: emitter.features & features::SIM_MASK,
            capacity: emitter.capacity,
            steps: emitter.steps.clone(),
        })
    }
}

#[derive(Resource)]
struct ParticleSimPipeline {
    layout: BindGroupLayout,
    shader: Handle<Shader>,
}

impl FromWorld for ParticleSimPipeline {
    fn from_world(world: &mut World) -> Self {
        let device = world.resource::<RenderDevice>();
        let layout = device.create_bind_group_layout(
            "particle sim layout",
            &BindGroupLayoutEntries::sequential(
                ShaderStages::COMPUTE,
                (
                    uniform_buffer::<SimParams>(true),
                    storage_buffer_sized(false, None),
                ),
            ),
        );
        let shader = world
            .resource::<AssetServer>()
            .load("embedded://particle_system/shaders/simulate.wgsl");
        Self { layout, shader }
    }
}

impl SpecializedComputePipeline for ParticleSimPipeline {
    type Key = u32;

    fn specialize(&self, features: u32) -> ComputePipelineDescriptor {
        ComputePipelineDescriptor {
            label: Some("particle simulate".into()),
            layout: vec![self.layout.clone()],
            push_constant_ranges: Vec::new(),
            shader: self.shader.clone(),
            shader_defs: shader_defs(features),
            entry_point: "simulate".into(),
            zero_initialize_workgroup_memory: false,
        }
    }
}

struct SimBatch {
    pipeline: CachedComputePipelineId,
    bind_group: BindGroup,
    /// (uniform offset, workgroups) per step
    steps: Vec<(u32, u32)>,
}

#[derive(Resource, Default)]
struct ParticleSimBatches {
    uniforms: DynamicUniformBuffer<SimParams>,
    usage: UniformUsage,
    /// keyed by (uniform buffer, particle buffer); either reallocating invalidates it
    bind_groups: HashMap<(BufferId, BufferId), BindGroup>,
    batches: Vec<SimBatch>,
}

// Prewarming many emitters can leave several MiB of CPU scratch and a large
// GPU buffer behind. Keep short pauses and ordinary frame variation cheap.
const SHRINK_MIN_PEAK_BYTES: u64 = 1024 * 1024;
const SHRINK_RATIO: u64 = 4;
const SHRINK_QUIET_FRAMES: u32 = 120;

#[derive(Default)]
struct UniformUsage {
    peak_bytes: u64,
    quiet_frames: u32,
}

impl UniformUsage {
    fn record_frame(&mut self, bytes: u64) {
        self.peak_bytes = self.peak_bytes.max(bytes);
        if self.peak_bytes >= SHRINK_MIN_PEAK_BYTES && bytes <= self.peak_bytes / SHRINK_RATIO {
            self.quiet_frames += 1;
        } else {
            self.quiet_frames = 0;
        }
    }

    fn should_reset(&self) -> bool {
        self.quiet_frames >= SHRINK_QUIET_FRAMES
    }
}

fn prepare_particle_sims(
    mut batches: ResMut<ParticleSimBatches>,
    emitters: Query<&ExtractedEmitter>,
    gpu_buffers: Res<RenderAssets<GpuShaderStorageBuffer>>,
    pipeline: Res<ParticleSimPipeline>,
    mut pipelines: ResMut<SpecializedComputePipelines<ParticleSimPipeline>>,
    pipeline_cache: Res<PipelineCache>,
    device: Res<RenderDevice>,
    queue: Res<RenderQueue>,
) {
    let ParticleSimBatches {
        uniforms,
        usage,
        bind_groups,
        batches,
    } = &mut *batches;
    batches.clear();
    if usage.should_reset() {
        *usage = UniformUsage::default();
        *uniforms = DynamicUniformBuffer::default();
    } else {
        uniforms.clear();
    }

    let mut pending = Vec::new();
    for emitter in &emitters {
        let Some(gpu_buffer) = gpu_buffers.get(&emitter.buffer) else {
            continue;
        };
        let steps = emitter
            .steps
            .iter()
            .filter(|step| step.slot_count > 0)
            .map(|step| {
                (
                    uniforms.push(step),
                    step.slot_count.div_ceil(WORKGROUP_SIZE),
                )
            })
            .collect::<Vec<_>>();
        if steps.is_empty() {
            continue;
        }
        let pipeline_id = pipelines.specialize(&pipeline_cache, &pipeline, emitter.features);
        pending.push((gpu_buffer.buffer.clone(), pipeline_id, steps));
    }
    // The last pushed offset accounts for alignment between steps.
    let bytes = pending
        .last()
        .and_then(|(_, _, steps)| steps.last())
        .map_or(0, |(offset, _)| {
            u64::from(*offset) + SimParams::min_size().get()
        });
    usage.record_frame(bytes);
    if pending.is_empty() {
        bind_groups.clear();
        return;
    }

    uniforms.write_buffer(&device, &queue);
    let (Some(uniform_buffer), Some(uniform_binding)) = (uniforms.buffer(), uniforms.binding())
    else {
        return;
    };
    let uniform_id = uniform_buffer.id();

    let mut used = Vec::with_capacity(pending.len());
    for (buffer, pipeline_id, steps) in pending {
        let key = (uniform_id, buffer.id());
        let bind_group = bind_groups
            .entry(key)
            .or_insert_with(|| {
                device.create_bind_group(
                    "particle sim",
                    &pipeline.layout,
                    &BindGroupEntries::sequential((
                        uniform_binding.clone(),
                        buffer.as_entire_binding(),
                    )),
                )
            })
            .clone();
        used.push(key);
        batches.push(SimBatch {
            pipeline: pipeline_id,
            bind_group,
            steps,
        });
    }
    bind_groups.retain(|key, _| used.contains(key));
}

#[derive(Debug, Hash, PartialEq, Eq, Clone, RenderLabel)]
struct ParticleSimLabel;

struct ParticleSimNode;

impl render_graph::Node for ParticleSimNode {
    fn run<'w>(
        &self,
        _graph: &mut render_graph::RenderGraphContext,
        render_context: &mut RenderContext<'w>,
        world: &'w World,
    ) -> Result<(), render_graph::NodeRunError> {
        let batches = world.resource::<ParticleSimBatches>();
        let pipeline_cache = world.resource::<PipelineCache>();

        for batch in &batches.batches {
            let Some(pipeline) = pipeline_cache.get_compute_pipeline(batch.pipeline) else {
                continue;
            };
            let mut pass =
                render_context
                    .command_encoder()
                    .begin_compute_pass(&ComputePassDescriptor {
                        label: Some("particle simulate"),
                        timestamp_writes: None,
                    });
            pass.set_pipeline(pipeline);
            for (offset, workgroups) in &batch.steps {
                pass.set_bind_group(0, &batch.bind_group, &[*offset]);
                pass.dispatch_workgroups(*workgroups, 1, 1);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "needs a GPU; run with --ignored"]
    fn active_emitter_rebinds_after_a_burst_and_can_grow_again() {
        let mut app = pipeline_test::web_limited_app();
        crate::embed_shaders(&mut app);
        app.add_plugins(ParticleSimulatePlugin);
        app.finish();
        app.cleanup();
        let errors = pipeline_test::gpu_errors(&app);
        let buffer = app
            .world_mut()
            .resource_mut::<Assets<ShaderStorageBuffer>>()
            .add(super::super::particle_buffer(1));
        app.update();

        let world = app.sub_app_mut(RenderApp).world_mut();
        let step = SimParams {
            slot_count: 1,
            ..default()
        };
        let emitter = world
            .spawn(ExtractedEmitter {
                buffer,
                features: 0,
                capacity: 1,
                steps: vec![step; 4096],
            })
            .id();
        let prepare = world.register_system(prepare_particle_sims);
        let uniform = |world: &World| {
            let sim = world.resource::<ParticleSimBatches>();
            let buffer = sim.uniforms.buffer().unwrap();
            assert!(!sim.batches.is_empty());
            assert!(sim
                .bind_groups
                .keys()
                .all(|(uniform, _)| *uniform == buffer.id()));
            (buffer.id(), buffer.size())
        };
        world.run_system(prepare).unwrap();
        let peak = uniform(world);
        assert!(peak.1 >= SHRINK_MIN_PEAK_BYTES);
        world
            .get_mut::<ExtractedEmitter>(emitter)
            .unwrap()
            .steps
            .truncate(1);
        for _ in 0..SHRINK_QUIET_FRAMES {
            world.run_system(prepare).unwrap();
            assert_eq!(uniform(world), peak);
        }
        world.run_system(prepare).unwrap();
        let small = uniform(world);
        assert_ne!(small.0, peak.0);
        assert!(small.1 < peak.1 / SHRINK_RATIO);

        world
            .get_mut::<ExtractedEmitter>(emitter)
            .unwrap()
            .steps
            .resize(4096, step);
        world.run_system(prepare).unwrap();
        let next = uniform(world);
        assert_ne!(next.0, small.0);
        assert_eq!(next.1, peak.1);
        assert!(errors.lock().unwrap().is_empty());
    }

    #[test]
    fn only_large_peaks_trigger_a_reset_after_idle_frames() {
        for (peak, expected) in [
            (SHRINK_MIN_PEAK_BYTES - 1, false),
            (SHRINK_MIN_PEAK_BYTES, true),
        ] {
            let mut usage = UniformUsage::default();
            usage.record_frame(peak);
            for _ in 0..SHRINK_QUIET_FRAMES {
                usage.record_frame(0);
            }
            assert_eq!(usage.should_reset(), expected);
        }
    }

    #[test]
    fn renewed_demand_restarts_the_quiet_period() {
        let mut usage = UniformUsage::default();
        let quiet = SHRINK_MIN_PEAK_BYTES / SHRINK_RATIO;
        usage.record_frame(SHRINK_MIN_PEAK_BYTES);
        for _ in 1..SHRINK_QUIET_FRAMES {
            usage.record_frame(quiet);
        }
        usage.record_frame(quiet + 1);
        for _ in 1..SHRINK_QUIET_FRAMES {
            usage.record_frame(quiet);
            assert!(!usage.should_reset());
        }
        usage.record_frame(quiet);
        assert!(usage.should_reset());
    }
}
