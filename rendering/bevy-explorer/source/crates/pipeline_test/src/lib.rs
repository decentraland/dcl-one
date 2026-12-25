//! The setup the `#[ignore]`d pipeline-compile tests share (see recipes.md), and a wait for work
//! off the main thread. Only ever a dev-dependency.

#![forbid(unsafe_code)]

use std::{
    fmt::Debug,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bevy::{
    app::PluginGroupBuilder,
    asset::{AssetEvents, RenderAssetUsages},
    core_pipeline::prepass::{DepthPrepass, NormalPrepass},
    log::LogPlugin,
    pbr::{
        check_entities_needing_specialization, environment_map::EnvironmentMapLight,
        EntitiesNeedingSpecialization, PbrPlugin,
    },
    prelude::*,
    render::{
        camera::RenderTarget,
        pipelined_rendering::PipelinedRenderingPlugin,
        render_resource::{
            BindingType, BufferBindingType, CachedPipelineState, Extent3d, PipelineCache,
            PipelineDescriptor, ShaderStages, TextureDimension, TextureFormat, TextureUsages,
            TextureViewDescriptor, TextureViewDimension,
        },
        renderer::RenderDevice,
        settings::{WgpuLimits, WgpuSettings},
        RenderApp, RenderPlugin,
    },
    window::ExitCondition,
    winit::WinitPlugin,
};

use assets::EmbedAssetsPlugin;

/// An app with the default plugins, a renderer with no window and the embedded assets. Add the
/// plugins under test, then `finish` and `cleanup` it.
pub fn headless_app() -> App {
    let mut app = headless_app_without_embedded_assets();
    app.add_plugins(EmbedAssetsPlugin);
    app
}

/// Register `EmbedAssetsPlugin` after the plugins under test to exercise the client's asset
/// registration order. Shader dependency requests must wait until startup.
pub fn headless_app_without_embedded_assets() -> App {
    let mut app = App::new();
    app.add_plugins(headless_plugins());
    app
}

/// `headless_app` held to WebGPU's default limits, so a material that binds more in one bind
/// group than the web allows fails here too (`assert_web_binding_budget` checks a pipeline's
/// bind groups together), and with meshes batched on the CPU, as on the web: the GPU batching
/// needs more storage buffers than those limits.
pub fn web_limited_app() -> App {
    let mut app = App::new();
    app.add_plugins(
        headless_plugins()
            .set(PbrPlugin {
                use_gpu_instance_buffer_builder: false,
                ..default()
            })
            .set(RenderPlugin {
                render_creation: WgpuSettings {
                    constrained_limits: Some(WgpuLimits::default()),
                    ..default()
                }
                .into(),
                ..default()
            }),
    );
    app.add_plugins(EmbedAssetsPlugin);
    app
}

fn headless_plugins() -> PluginGroupBuilder {
    DefaultPlugins
        .build()
        .disable::<LogPlugin>()
        .disable::<WinitPlugin>()
        .disable::<bevy::gilrs::GilrsPlugin>()
        // keeps the render app in this app, so the pipeline cache is readable
        .disable::<PipelinedRenderingPlugin>()
        .set(WindowPlugin {
            primary_window: None,
            exit_condition: ExitCondition::DontExit,
            close_when_requested: false,
        })
}

/// Panics in a frame that gives a mesh the material `M` too late for that frame's list of meshes
/// that need a pipeline. The render world panics on such a mesh if it is visible in that frame.
/// For an app with no renderer: it adds the list as `MaterialPlugin<M>` does, unless that plugin is
/// already in the app.
pub fn require_new_meshes_listed<M: Material>(app: &mut App) {
    if !app
        .world()
        .contains_resource::<EntitiesNeedingSpecialization<M>>()
    {
        app.init_resource::<EntitiesNeedingSpecialization<M>>()
            .add_systems(
                PostUpdate,
                check_entities_needing_specialization::<M>.after(AssetEvents),
            );
    }
    app.add_systems(
        Last,
        |new: Query<Entity, (With<Mesh3d>, Added<MeshMaterial3d<M>>)>,
         listed: Res<EntitiesNeedingSpecialization<M>>| {
            let missed = new.iter().filter(|mesh| !listed.contains(mesh)).count();
            assert_eq!(
                missed,
                0,
                "of {} meshes given {} this frame, not in its list",
                new.iter().count(),
                std::any::type_name::<M>()
            );
        },
    );
}

/// A small image for a camera to render to.
pub fn render_target(app: &mut App) -> Handle<Image> {
    let mut target = Image::new_fill(
        Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &[0, 0, 0, 0],
        TextureFormat::Bgra8UnormSrgb,
        RenderAssetUsages::all(),
    );
    target.texture_descriptor.usage |= TextureUsages::RENDER_ATTACHMENT;
    app.world_mut().resource_mut::<Assets<Image>>().add(target)
}

/// Spawns two cameras at `from` looking at `looking_at`, rendering to a new `render_target`, and a
/// shadowing sun, so every pipeline variant a lit material is drawn with is queued:
/// - one with the depth and normal prepasses and a one-texel sky as its environment map;
/// - one with a depth prepass alone, as the client's camera has with the avatar outline off,
///   whose prepass has no fragment output.
pub fn spawn_prepass_cameras(app: &mut App, from: Vec3, looking_at: Vec3) {
    let target = render_target(app);
    let world = app.world_mut();
    let sky = sky_cube(&mut world.resource_mut::<Assets<Image>>());
    let transform = Transform::from_translation(from).looking_at(looking_at, Vec3::Y);
    world.spawn((
        Camera3d::default(),
        DepthPrepass,
        NormalPrepass,
        Camera {
            target: RenderTarget::Image(target.clone().into()),
            ..default()
        },
        transform,
        EnvironmentMapLight {
            diffuse_map: sky.clone(),
            specular_map: sky,
            intensity: 1.0,
            ..default()
        },
    ));
    world.spawn((
        Camera3d::default(),
        DepthPrepass,
        Camera {
            target: RenderTarget::Image(target.into()),
            order: 1,
            ..default()
        },
        transform,
    ));
    world.spawn((
        DirectionalLight {
            shadows_enabled: true,
            ..default()
        },
        Transform::from_xyz(1.0, 3.0, 2.0).looking_at(Vec3::ZERO, Vec3::Y),
    ));
}

/// A one-texel cube map, standing in for the sky's environment map.
fn sky_cube(images: &mut Assets<Image>) -> Handle<Image> {
    let mut cube = Image::new_fill(
        Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 6,
        },
        TextureDimension::D2,
        &[128, 160, 200, 255],
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::all(),
    );
    cube.texture_view_descriptor = Some(TextureViewDescriptor {
        dimension: Some(TextureViewDimension::Cube),
        ..default()
    });
    images.add(cube)
}

/// The errors the GPU device reports outside an error scope, from this call on: a bind group that
/// does not match its layout, a buffer bound too small, a shader module that fails validation.
/// Call it on a finished app, before the frames under test, and assert the list is empty after
/// them. Without it wgpu panics on the thread that reports the error.
pub fn gpu_errors(app: &App) -> Arc<Mutex<Vec<String>>> {
    let errors = Arc::new(Mutex::new(Vec::new()));
    let reported = errors.clone();
    app.world()
        .resource::<RenderDevice>()
        .wgpu_device()
        .on_uncaptured_error(Box::new(move |error: wgpu::Error| {
            reported.lock().unwrap().push(error.to_string());
        }));
    errors
}

/// Updates the app until every pipeline it queues has compiled, and returns how many did. Panics
/// on a pipeline error, or when one is still compiling after two minutes.
pub fn compile_pipelines(app: &mut App) -> usize {
    // a few frames queue every pipeline; then they compile in the background
    for _ in 0..10 {
        app.update();
    }
    let started = Instant::now();
    loop {
        app.update();
        let cache = app.sub_app(RenderApp).world().resource::<PipelineCache>();
        let (mut ok, mut pending, mut errors) = (0, 0, Vec::new());
        for pipeline in cache.pipelines() {
            match &pipeline.state {
                CachedPipelineState::Ok(_) => ok += 1,
                CachedPipelineState::Err(error) => errors.push(error.to_string()),
                _ => pending += 1,
            }
        }
        if pending == 0 {
            assert!(
                errors.is_empty(),
                "pipeline errors:\n{}",
                errors.join("\n\n")
            );
            println!("{ok} pipelines compiled");
            return ok;
        }
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "{pending} pipelines still compiling"
        );
    }
}

/// How many compiled pipelines have the shader at `path` as their fragment stage. Panics when
/// that shader never loaded.
pub fn fragment_pipelines(app: &App, path: &str) -> usize {
    let shader = app
        .world()
        .resource::<AssetServer>()
        .get_handle::<Shader>(path)
        .unwrap_or_else(|| panic!("{path} never loaded"))
        .id();
    let cache = app.sub_app(RenderApp).world().resource::<PipelineCache>();
    cache
        .pipelines()
        .filter(|pipeline| {
            matches!(
                &pipeline.descriptor,
                PipelineDescriptor::RenderPipelineDescriptor(descriptor)
                    if descriptor.fragment.as_ref()
                        .is_some_and(|fragment| fragment.shader.id() == shader)
            ) && matches!(pipeline.state, CachedPipelineState::Ok(_))
        })
        .count()
}

/// Per-stage binding counts for one stage of a pipeline layout.
#[derive(Clone, Copy, Default)]
struct StageBindings {
    sampled_textures: u32,
    samplers: u32,
    uniform_buffers: u32,
    storage_buffers: u32,
    storage_textures: u32,
}

impl StageBindings {
    const fn add(self, other: Self) -> Self {
        Self {
            sampled_textures: self.sampled_textures + other.sampled_textures,
            samplers: self.samplers + other.samplers,
            uniform_buffers: self.uniform_buffers + other.uniform_buffers,
            storage_buffers: self.storage_buffers + other.storage_buffers,
            storage_textures: self.storage_textures + other.storage_textures,
        }
    }
}

/// Bindings the mesh view (group 0) and worst-case morphed/skinned mesh layout (group 1) occupy
/// in a web build, for a camera with the depth and normal prepasses (as the client's has while
/// the avatar outline is on), no irradiance volumes and no binding arrays:
/// - fragment: 9 sampled textures (point/directional shadow maps, SSAO, diffuse/specular env
///   cubes, tonemapping LUT, depth/normal prepasses, transmission), 5 samplers, 7 uniform buffers
///   (6 dynamic), 4 storage buffers (3 clustered forward + mesh model).
/// - vertex: 1 sampled texture (morph targets), 3 uniform buffers (view, globals, dynamic morph
///   weights), 3 storage buffers (visibility ranges, mesh model, skinning).
const WEB_BASE_FRAGMENT: StageBindings = StageBindings {
    sampled_textures: 9,
    samplers: 5,
    uniform_buffers: 7,
    storage_buffers: 4,
    storage_textures: 0,
};

const WEB_BASE_VERTEX: StageBindings = StageBindings {
    sampled_textures: 1,
    samplers: 0,
    uniform_buffers: 3,
    storage_buffers: 3,
    storage_textures: 0,
};

/// Dynamic uniform buffers in group 0 (view, lights, fog, light probes, SSR, env map) plus
/// group 1 (morph weights).
const WEB_BASE_DYNAMIC_UNIFORMS: u32 = 7;

/// Panics if the main pass of a mesh with material `M` exceeds any WebGPU default binding limit
/// (`WgpuLimits::default()`), which a browser holds some devices to.
///
/// Checks sampled textures, samplers, uniform buffers, storage buffers and storage textures in
/// both the vertex and fragment stages, plus dynamic uniform and storage buffers over the whole
/// pipeline, using the material's non-bindless layout (as on the web). wgpu holds a pipeline
/// layout to the per-stage limits one bind group at a time (only dynamic buffers are counted
/// over the pipeline), so `web_limited_app` does not catch a pipeline whose bind groups exceed
/// them together: the mesh view and mesh are counted here as `WEB_BASE_*`.
pub fn assert_web_binding_budget<M: Material>(app: &App) {
    let device = app.sub_app(RenderApp).world().resource::<RenderDevice>();
    // the web has no bindless materials
    let entries = M::bind_group_layout_entries(device, true);
    let mut vertex = StageBindings::default();
    let mut fragment = StageBindings::default();
    let mut dynamic_uniforms = 0u32;
    let mut dynamic_storages = 0u32;

    for entry in &entries {
        let count = entry.count.map_or(1, |c| c.get());
        if let BindingType::Buffer {
            ty,
            has_dynamic_offset: true,
            ..
        } = entry.ty
        {
            match ty {
                BufferBindingType::Uniform => dynamic_uniforms += count,
                BufferBindingType::Storage { .. } => dynamic_storages += count,
            }
        }
        for (stage, target) in [
            (ShaderStages::VERTEX, &mut vertex),
            (ShaderStages::FRAGMENT, &mut fragment),
        ] {
            if !entry.visibility.contains(stage) {
                continue;
            }
            match entry.ty {
                BindingType::Texture { .. } => target.sampled_textures += count,
                BindingType::Sampler(_) => target.samplers += count,
                BindingType::Buffer {
                    ty: BufferBindingType::Uniform,
                    ..
                } => target.uniform_buffers += count,
                BindingType::Buffer {
                    ty: BufferBindingType::Storage { .. },
                    ..
                } => target.storage_buffers += count,
                BindingType::StorageTexture { .. } => target.storage_textures += count,
                BindingType::AccelerationStructure => {}
            }
        }
    }

    let limits = WgpuLimits::default();
    let name = std::any::type_name::<M>();
    for (stage_name, base, material) in [
        ("vertex", WEB_BASE_VERTEX, vertex),
        ("fragment", WEB_BASE_FRAGMENT, fragment),
    ] {
        let total = base.add(material);
        for (kind, base_n, mat_n, total_n, limit) in [
            (
                "sampled textures",
                base.sampled_textures,
                material.sampled_textures,
                total.sampled_textures,
                limits.max_sampled_textures_per_shader_stage,
            ),
            (
                "samplers",
                base.samplers,
                material.samplers,
                total.samplers,
                limits.max_samplers_per_shader_stage,
            ),
            (
                "uniform buffers",
                base.uniform_buffers,
                material.uniform_buffers,
                total.uniform_buffers,
                limits.max_uniform_buffers_per_shader_stage,
            ),
            (
                "storage buffers",
                base.storage_buffers,
                material.storage_buffers,
                total.storage_buffers,
                limits.max_storage_buffers_per_shader_stage,
            ),
            (
                "storage textures",
                base.storage_textures,
                material.storage_textures,
                total.storage_textures,
                limits.max_storage_textures_per_shader_stage,
            ),
        ] {
            assert!(
                total_n <= limit,
                "{name} ({stage_name}): base {base_n} + material {mat_n} = {total_n} {kind}, \
                 exceeds WebGPU default limit of {limit}",
            );
        }
    }
    assert!(
        WEB_BASE_DYNAMIC_UNIFORMS + dynamic_uniforms
            <= limits.max_dynamic_uniform_buffers_per_pipeline_layout,
        "{name}: base {WEB_BASE_DYNAMIC_UNIFORMS} + material {dynamic_uniforms} dynamic uniform \
         buffers exceeds WebGPU default limit of {}",
        limits.max_dynamic_uniform_buffers_per_pipeline_layout,
    );
    assert!(
        dynamic_storages <= limits.max_dynamic_storage_buffers_per_pipeline_layout,
        "{name}: material {dynamic_storages} dynamic storage buffers exceeds WebGPU default limit \
         of {}",
        limits.max_dynamic_storage_buffers_per_pipeline_layout,
    );
}

/// How long `update_until` waits before it fails.
const DEADLINE: Duration = Duration::from_secs(30);

/// Updates `app` until `pending` lists nothing, and panics naming what `pending` still listed
/// once `DEADLINE` has passed.
///
/// Assets decode on the IO task pool, which every test in the process shares, so how many frames
/// a load takes depends on what the other tests are doing: the wait is measured on the clock, and
/// the thread sleeps between frames so the pool gets to run.
pub fn update_until<T: Debug>(app: &mut App, mut pending: impl FnMut(&mut App) -> Vec<T>) {
    let deadline = Instant::now() + DEADLINE;
    loop {
        app.update();
        let pending = pending(app);
        if pending.is_empty() {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "still pending after {DEADLINE:?}: {pending:?}"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
}
