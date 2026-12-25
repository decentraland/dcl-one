use super::*;
use bevy::render::render_resource::Extent3d;
use common::{lod::Lod, sync::MutexExt};
use std::time::Duration;

use crate::{SceneBound, SCENE_MATERIAL_NO_DITHERING_MESH_TAG};
use bevy::{
    core_pipeline::{
        prepass::{DepthPrepass, NormalPrepass},
        tonemapping::{DebandDither, Tonemapping},
    },
    render::{
        camera::RenderTarget,
        gpu_readback::{Readback, ReadbackComplete},
        render_resource::TextureUsages,
    },
    time::TimeUpdateStrategy,
};

fn setup(app: &mut App, width: u32, height: u32) -> (Handle<Image>, Entity, Vec<u8>) {
    app.insert_resource(common::structs::PreviewMode {
        is_preview: true,
        ..default()
    });
    app.add_plugins(crate::SceneBoundPlugin);
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
    app.finish();
    app.cleanup();
    let target = pipeline_test::render_target(app);

    let world = app.world_mut();
    let mut images = world.resource_mut::<Assets<Image>>();
    let image = images.get_mut(&target).unwrap();
    image.resize(Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    });
    image.texture_descriptor.usage |= TextureUsages::COPY_SRC;
    let camera = world
        .spawn((
            Camera3d::default(),
            common::structs::PrimaryCamera::default(),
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

    #[cfg(not(feature = "webgl2"))]
    let noise = world
        .resource::<Assets<bevy::render::storage::ShaderStorageBuffer>>()
        .get(&crate::LOD_NOISE)
        .unwrap()
        .data
        .clone()
        .unwrap();
    #[cfg(feature = "webgl2")]
    let noise = Vec::new();
    (target, camera, noise.into_iter().take(4096).collect())
}

fn capture(app: &mut App, target: &Handle<Image>) -> Vec<u8> {
    let (sink, data) = std::sync::mpsc::channel();
    let readback = app
        .world_mut()
        .spawn(Readback::texture(target.clone()))
        .observe(move |event: Trigger<ReadbackComplete>| {
            let _ = sink.send(event.event().0.clone());
        })
        .id();

    let mut result = None;
    pipeline_test::update_until(app, |_| {
        result = data.try_recv().ok();
        if result.is_some() {
            vec![]
        } else {
            vec!["GPU readback"]
        }
    });
    app.world_mut().despawn(readback);
    result.unwrap()
}

#[cfg(feature = "webgl2")]
#[test]
#[ignore = "requires a GPU"]
fn lod_webgl2_coverage() {
    check_coverage(pipeline_test::headless_app());
}

#[cfg(not(feature = "webgl2"))]
#[test]
#[ignore = "requires a GPU"]
fn lod_blue_noise_coverage() {
    check_coverage(pipeline_test::headless_app());
}

#[cfg(not(feature = "webgl2"))]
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

// This fixture has just the two opaque LOD members and a single camera with
// a normal prepass. A depth-only variant of bound_prepass is the shadow pass.
fn assert_fading_passes(app: &App) {
    use bevy::render::{
        render_resource::{CachedPipelineState, PipelineCache, PipelineDescriptor},
        RenderApp,
    };
    let assets = app.world().resource::<AssetServer>();
    let shader = |path: &'static str| assets.get_handle::<Shader>(path).unwrap().id();
    let color = shader("embedded://shaders/bound_material.wgsl");
    let prepass = shader("embedded://shaders/bound_prepass.wgsl");
    let cache = app.sub_app(RenderApp).world().resource::<PipelineCache>();
    let mut passes = [false; 3];
    for pipeline in cache.pipelines() {
        let PipelineDescriptor::RenderPipelineDescriptor(descriptor) = &pipeline.descriptor else {
            continue;
        };
        let Some(fragment) = &descriptor.fragment else {
            continue;
        };
        if !matches!(pipeline.state, CachedPipelineState::Ok(_))
            || !fragment
                .shader_defs
                .contains(&ShaderDefVal::UInt("LOD_FADE_MASK".into(), FADE))
        {
            continue;
        }
        if fragment.shader.id() == color {
            passes[0] = true;
        } else if fragment.shader.id() == prepass {
            let normal = fragment.shader_defs.contains(&"NORMAL_PREPASS".into());
            passes[if normal { 1 } else { 2 }] = true;
        }
    }
    assert_eq!(
        passes, [true; 3],
        "fading draws require colour, camera prepass and shadow fragments"
    );
}

fn check_coverage(mut app: App) {
    let (target, camera, noise) = setup(&mut app, 64, 64);
    let errors = pipeline_test::gpu_errors(&app);
    let world = app.world_mut();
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
    world.spawn((
        DirectionalLight {
            shadows_enabled: true,
            ..default()
        },
        Transform::from_xyz(2., 3., 5.).looking_at(Vec3::ZERO, Vec3::Y),
    ));
    let root = world
        .spawn(LodGroup::new(
            1.,
            [Lod::new(0.5, [fine]), Lod::new(0., [coarse])],
        ))
        .id();
    pipeline_test::compile_pipelines(&mut app);
    pipeline_test::assert_web_binding_budget::<SceneMaterial>(&app);

    let reported = errors.lock_ignore_poison();
    assert!(reported.is_empty(), "{:?}", reported.first());
    drop(reported);
    app.world_mut()
        .get_mut::<Transform>(camera)
        .unwrap()
        .translation
        .z = 4.;
    app.update();
    for entity in [fine, coarse] {
        assert_ne!(app.world().get::<MeshTag>(entity).unwrap().0 & FADE, 0);
    }
    pipeline_test::compile_pipelines(&mut app);
    assert_fading_passes(&app);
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

        let bytes = capture(&mut app, &target);
        let (pixels, remainder) = bytes.as_chunks::<4>();
        assert!(remainder.is_empty());
        assert_eq!(pixels.len(), 4096);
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
        if cfg!(feature = "webgl2") {
            // The fallback hashes coordinates, so the split is approximate.
            assert!(red.abs_diff([4092, 3072, 2048, 1024, 0][frame]) < 96);
        } else {
            assert_eq!(red, [4080, 3072, 2048, 1024, 0][frame]);
        }
    }
}

// Two original, self-contained props. Each GLB stores the detailed mesh first and
// a second mesh with fewer radial segments and a simpler profile, sharing the UV art.
#[cfg(not(feature = "webgl2"))]
fn example(app: &mut App, name: &'static str, bytes: &'static [u8], x: f32) -> [Entity; 2] {
    use bevy::{
        asset::io::embedded::EmbeddedAssetRegistry,
        gltf::{Gltf, GltfMesh},
    };
    let path = std::path::Path::new(name);
    app.world()
        .resource::<EmbeddedAssetRegistry>()
        .insert_asset(path.to_owned(), path, bytes);
    let handle = app
        .world()
        .resource::<AssetServer>()
        .load::<Gltf>(format!("embedded://{name}"));
    pipeline_test::update_until(app, |app| {
        let server = app.world().resource::<AssetServer>();
        if server.is_loaded_with_dependencies(&handle) {
            vec![]
        } else {
            vec![server.load_state(handle.id())]
        }
    });
    let w = app.world_mut();
    let meshes = &w.resource::<Assets<Gltf>>().get(&handle).unwrap().meshes;
    let [fine, coarse] = [0, 1].map(|i| {
        w.resource::<Assets<GltfMesh>>()
            .get(&meshes[i])
            .unwrap()
            .primitives[0]
            .clone()
    });
    let triangles = |mesh: &Handle<Mesh>| {
        w.resource::<Assets<Mesh>>()
            .get(mesh)
            .unwrap()
            .indices()
            .unwrap()
            .len()
            / 3
    };
    assert!(triangles(&fine.mesh) > triangles(&coarse.mesh));
    assert_eq!(fine.material, coarse.material);
    let base = w
        .resource::<Assets<StandardMaterial>>()
        .get(fine.material.unwrap().id())
        .unwrap();
    assert!(base.base_color_texture.is_some());
    let material = crate::gltf_scene_material(base, SceneBound::new_unbounded());
    let material = w.resource_mut::<Assets<SceneMaterial>>().add(material);
    [fine.mesh, coarse.mesh].map(|mesh| {
        w.spawn((
            Mesh3d(mesh),
            MeshMaterial3d(material.clone()),
            MeshTag(SCENE_MATERIAL_NO_DITHERING_MESH_TAG),
            Transform::from_xyz(x, 0., 0.).with_rotation(Quat::from_rotation_x(0.18)),
        ))
        .id()
    })
}

#[cfg(not(feature = "webgl2"))]
#[test]
#[ignore = "requires a GPU"]
fn textured_lod_crossfade() {
    use image::{
        codecs::gif::{GifEncoder, Repeat},
        Delay, Frame, RgbaImage,
    };
    const WIDTH: u32 = 512;
    const HEIGHT: u32 = 256;
    let mut app = pipeline_test::headless_app();
    app.add_plugins(console::ConsolePlugin {
        add_bevy_console: false,
    });
    let (target, camera, noise) = setup(&mut app, WIDTH, HEIGHT);
    let errors = pipeline_test::gpu_errors(&app);
    let [left, left_low] = example(
        &mut app,
        "vase.glb",
        include_bytes!("../../tests/assets/vase.glb"),
        -1.08,
    );
    let toggle = |app: &mut App| {
        app.world_mut()
            .send_event(bevy_console::ConsoleCommandEntered {
                command_name: "/debug_lod".into(),
                args: vec!["--example".into()],
                responder: None,
            });
        app.update();
    };
    app.world_mut()
        .get_mut::<Transform>(camera)
        .unwrap()
        .translation
        .z = 3.;
    app.update();
    toggle(&mut app);
    let world = app.world_mut();
    let group = world
        .query_filtered::<Entity, With<LodGroup>>()
        .single(world)
        .unwrap();
    assert_eq!(
        world.get::<Transform>(group).unwrap().translation,
        Vec3::ZERO
    );
    let [right, right_low] =
        [0, 1].map(|i| world.get::<LodGroup>(group).unwrap().levels[i].renderers[0]);
    for entity in [right, right_low] {
        world.get_mut::<Transform>(entity).unwrap().translation.x = 1.08;
    }
    for (level, vase) in world
        .get_mut::<LodGroup>(group)
        .unwrap()
        .levels
        .iter_mut()
        .zip([left, left_low])
    {
        level.renderers.push(vase);
    }
    world.insert_resource(AmbientLight {
        brightness: 520.,
        ..default()
    });
    world.spawn((
        DirectionalLight {
            illuminance: 3200.,
            ..default()
        },
        Transform::from_xyz(-3., 5., 4.).looking_at(Vec3::ZERO, Vec3::Y),
    ));
    pipeline_test::update_until(&mut app, |app| {
        let w = app.world();
        let ready = [right, right_low].iter().all(|e| {
            w.resource::<Assets<Mesh>>()
                .contains(&w.get::<Mesh3d>(*e).unwrap().0)
        });
        let handle = &w.get::<MeshMaterial3d<SceneMaterial>>(right).unwrap().0;
        let texture = w
            .resource::<Assets<SceneMaterial>>()
            .get(handle)
            .unwrap()
            .base
            .base_color_texture
            .as_ref()
            .unwrap();
        if ready && w.resource::<Assets<Image>>().contains(texture) {
            vec![]
        } else {
            vec!["lantern meshes and texture"]
        }
    });
    let w = app.world();
    let triangles = [right, right_low].map(|e| {
        w.resource::<Assets<Mesh>>()
            .get(&w.get::<Mesh3d>(e).unwrap().0)
            .unwrap()
            .indices()
            .unwrap()
            .len()
            / 3
    });
    assert_eq!(triangles, [832, 36]);
    pipeline_test::compile_pipelines(&mut app);
    assert_eq!(
        app.world().get::<LodState>(group),
        Some(&LodState::Showing(0))
    );
    // Cross the screen-height threshold. Keep the same camera for the entire
    // fade and both reference renders so individual texels can be compared.
    app.world_mut()
        .get_mut::<Transform>(camera)
        .unwrap()
        .translation
        .z = 3.3;
    let mut frames = Vec::new();
    for step in 0..=10 {
        app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            if step == 0 { 0 } else { 50 },
        )));
        app.update();
        app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
        frames.push(capture(&mut app, &target));
    }
    assert_eq!(
        app.world().get::<LodState>(group),
        Some(&LodState::Showing(1))
    );
    app.world_mut()
        .get_mut::<LodGroup>(group)
        .unwrap()
        .forced_level = Some(0);
    app.update();
    let full = capture(&mut app, &target);
    let low = &frames[10];
    let mut changed = [0; 2];
    let pixels = full.as_chunks::<4>().0.iter().zip(low.as_chunks::<4>().0);
    for (i, (a, b)) in pixels.enumerate() {
        let x = i % WIDTH as usize;
        let y = i / WIDTH as usize;
        let rank = noise[(y % 64) * 64 + x % 64];
        if a != b {
            changed[x / (WIDTH as usize / 2)] += 1;
        }
        let expected = if rank < 128 { a } else { b };
        assert_eq!(&frames[5][i * 4..i * 4 + 4], expected, "at {x},{y}");
    }
    assert!(changed.iter().all(|&n| n > 1000), "{changed:?}");
    toggle(&mut app);
    assert!(app.world().get_entity(group).is_err());
    assert!(app.world().get_entity(right).is_err());
    assert!(app.world().get_entity(right_low).is_err());
    assert!(errors.lock_ignore_poison().is_empty());
    if let Some(path) = std::env::var_os("LOD_CAPTURE_GIF") {
        let mut gif = GifEncoder::new_with_speed(std::fs::File::create(path).unwrap(), 10);
        gif.set_repeat(Repeat::Infinite).unwrap();
        // Hold the two unmasked endpoints for inspection around the timed transition.
        for (i, mut bytes) in std::iter::once(full).chain(frames).enumerate() {
            for pixel in bytes.as_chunks_mut::<4>().0 {
                pixel.swap(0, 2);
            }
            let rgba = RgbaImage::from_raw(WIDTH, HEIGHT, bytes).unwrap();
            let delay = if i == 0 || i == 11 { 850 } else { 50 };
            gif.encode_frame(Frame::from_parts(
                rgba,
                0,
                0,
                Delay::from_numer_denom_ms(delay, 1),
            ))
            .unwrap();
        }
    }
}
