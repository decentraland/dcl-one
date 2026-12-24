use bevy::prelude::*;

// A depth-only pass that writes through the fade occludes the green card behind it.
#[test]
#[ignore = "headless GPU depth readback"]
fn landscape_fade_reveals_background_in_both_prepasses() {
    use super::TreeMaterial;
    use bevy::{
        core_pipeline::{
            prepass::{DepthPrepass, NormalPrepass},
            tonemapping::{DebandDither, Tonemapping},
        },
        render::{
            camera::{Exposure, RenderTarget},
            gpu_readback::{Readback, ReadbackComplete},
            render_resource::TextureUsages,
            view::VisibilityRange,
        },
    };
    let mut app = pipeline_test::headless_app();
    app.add_plugins(MaterialPlugin::<TreeMaterial>::default());
    super::embed_shaders(&mut app);
    app.insert_resource(AmbientLight {
        brightness: 0.0,
        ..default()
    });
    app.finish();
    app.cleanup();
    let errors = pipeline_test::gpu_errors(&app);
    let target = pipeline_test::render_target(&mut app);
    let world = app.world_mut();
    world
        .resource_mut::<Assets<Image>>()
        .get_mut(&target)
        .unwrap()
        .texture_descriptor
        .usage |= TextureUsages::COPY_SRC;
    let camera = world
        .spawn((
            Camera3d::default(),
            Camera {
                target: RenderTarget::Image(target.clone().into()),
                clear_color: ClearColorConfig::Custom(Color::BLACK),
                ..default()
            },
            Exposure::BLENDER,
            DepthPrepass,
            Msaa::Off,
            Tonemapping::None,
            DebandDither::Disabled,
            Transform::IDENTITY,
        ))
        .id();
    let mesh = world
        .resource_mut::<Assets<Mesh>>()
        .add(Rectangle::new(20.0, 20.0));
    let background = world
        .resource_mut::<Assets<StandardMaterial>>()
        .add(StandardMaterial {
            base_color: Color::srgb(0.0, 1.0, 0.0),
            unlit: true,
            ..default()
        });
    world.spawn((
        Mesh3d(mesh.clone()),
        MeshMaterial3d(background),
        Transform::from_xyz(0.0, 0.0, -6.0),
    ));
    // Exercise the production material extension, vertex and fragment entry points.
    // No textures or lights. Opaque and alpha-cutoff cases have identical silhouettes.
    let cards = [AlphaMode::Opaque, AlphaMode::Mask(0.5)].map(|alpha_mode| {
        world
            .resource_mut::<Assets<TreeMaterial>>()
            .add(TreeMaterial {
                base: StandardMaterial {
                    base_color: Color::srgb(1.0, 0.0, 0.0),
                    emissive: LinearRgba::new(20.0, 0.0, 0.0, 1.0),
                    alpha_mode,
                    ..default()
                },
                extension: default(),
            })
    });
    // At distance 4 in [3,5], the signed range step is exactly +8.
    let foreground = world
        .spawn((
            Mesh3d(mesh),
            MeshMaterial3d(cards[0].clone()),
            Transform::from_xyz(0.0, 0.0, -4.0),
            VisibilityRange {
                start_margin: 0.0..0.0,
                end_margin: 3.0..5.0,
                use_aabb: false,
            },
        ))
        .id();
    for (masked, material) in [false, true].into_iter().zip(cards) {
        app.world_mut()
            .entity_mut(foreground)
            .insert(MeshMaterial3d(material));
        for normal in [false, true] {
            if normal {
                app.world_mut().entity_mut(camera).insert(NormalPrepass);
            } else {
                app.world_mut().entity_mut(camera).remove::<NormalPrepass>();
            }
            pipeline_test::compile_pipelines(&mut app);
            for _ in 0..4 {
                app.update();
            }
            let (tx, rx) = std::sync::mpsc::channel();
            let readback = app
                .world_mut()
                .spawn(Readback::texture(target.clone()))
                .observe(move |event: Trigger<ReadbackComplete>| {
                    let _ = tx.send(event.event().0.clone());
                })
                .id();
            let mut pixels = None;
            pipeline_test::update_until(&mut app, |_| {
                pixels = rx.try_recv().ok();
                if pixels.is_some() {
                    vec![]
                } else {
                    vec!["landscape card readback"]
                }
            });
            app.world_mut().despawn(readback);
            let pixels = pixels.unwrap();
            assert_eq!(pixels.len(), 64 * 64 * 4);
            let mut counts = [0usize; 4];
            // Bgra8UnormSrgb, 256 bytes per row without padding.
            for p in pixels.as_chunks::<4>().0 {
                let class = match (p[2] > 127, p[1] > 127, p[0] > 127) {
                    (true, false, false) => 0,
                    (false, true, false) => 1,
                    (false, false, false) => 2,
                    _ => 3,
                };
                counts[class] += 1;
            }
            assert_eq!(
                counts,
                [2048, 2048, 0, 0],
                "normal={normal} masked={masked}"
            );
        }
    }
    let failures = errors.lock().unwrap();
    assert!(failures.is_empty(), "GPU errors: {failures:?}");
}
