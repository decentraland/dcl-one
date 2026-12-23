use super::*;
use bevy_console::ConsoleCommand;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

pub(super) fn register(app: &mut App) {
    app.add_console_command::<LodCommand, _>(debug_lod)
        .add_preview_debug_inputs(DebugSection {
            title: "LOD groups",
            query: "/debug_lod",
            fields: &[
                ("Groups", "groups"),
                ("Blending", "blending"),
                ("Culled", "culled"),
            ],
            actions: &[
                ("Toggle lantern", "/debug_lod --example"),
                ("Restore defaults", "/debug_lod --reset"),
            ],
            inputs: &[
                DebugInput {
                    label: "Crossfade duration (seconds)",
                    field: "seconds",
                    command: "/debug_lod --seconds {value}",
                    kind: DebugInputKind::Number {
                        min: 0.0,
                        max: 60.,
                        step: 0.001,
                    },
                },
                DebugInput {
                    label: "LOD bias",
                    field: "bias",
                    command: "/debug_lod --bias {value}",
                    kind: DebugInputKind::Number {
                        min: 0.01,
                        max: 100.,
                        step: 0.01,
                    },
                },
            ],
        });
}

/// Inspect LOD groups or change their shared quality settings for this session.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_lod")]
struct LodCommand {
    #[arg(long)]
    seconds: Option<f32>,
    #[arg(long)]
    bias: Option<f32>,
    #[arg(long)]
    reset: bool,
    /// Toggle the textured lantern in front of the player camera.
    #[arg(long)]
    example: bool,
}

fn debug_lod(
    preview: Option<Res<common::structs::PreviewMode>>,
    mut commands: Commands,
    mut cmd: ConsoleCommand<LodCommand>,
    cameras: Query<&GlobalTransform, With<PrimaryCamera>>,
    examples: Query<Entity, With<ExampleLantern>>,
    mut settings: ResMut<LodSettings>,
    groups: Query<(&LodGroup, &LodState)>,
) {
    let Some(Ok(args)) = cmd.take() else { return };
    if (args.example || args.reset || args.seconds.is_some() || args.bias.is_some())
        && !preview.is_some_and(|p| p.is_preview)
    {
        cmd.reply_failed("LOD changes and the example are available in preview mode");
        return;
    }
    if args.seconds.is_some_and(|x| !x.is_finite() || x < 0.)
        || args.bias.is_some_and(|x| !x.is_finite() || x <= 0.)
    {
        cmd.reply_failed("Use a finite nonnegative duration and a finite positive bias");
        return;
    }
    if args.example {
        if let Ok(entity) = examples.single() {
            commands.entity(entity).try_despawn();
        } else if let Ok(camera) = cameras.single() {
            let position = camera.translation() + camera.forward() * 3.;
            commands.queue(move |world: &mut World| {
                spawn_lantern(world, position);
            });
        } else {
            cmd.reply_failed("A player camera is required to place the lantern");
            return;
        }
    }
    if args.reset {
        *settings = LodSettings::default();
    }
    if let Some(seconds) = args.seconds {
        settings.cross_fade_animation_duration = seconds;
    }
    if let Some(bias) = args.bias {
        settings.bias = bias;
    }
    let mut blending = 0;
    let mut culled = 0;
    for (group, state) in &groups {
        match state {
            LodState::Fading { .. } => blending += 1,
            LodState::Showing(i) if *i == group.levels.len() => culled += 1,
            _ => {}
        }
    }
    cmd.reply_ok(
        json!({"groups": groups.iter().len(), "blending": blending, "culled": culled,
        "seconds": settings.cross_fade_animation_duration, "bias":settings.bias})
        .to_string(),
    );
}

#[derive(Component)]
struct ExampleLantern;

// The preview command and the GPU capture share this 23 KiB textured example.
// Loading by glTF labels lets the group bind before the assets finish loading.
fn spawn_lantern(world: &mut World, position: Vec3) -> Entity {
    use bevy::{asset::io::embedded::EmbeddedAssetRegistry, gltf::GltfAssetLabel};
    use common::lod::Lod;
    const URI: &str = "embedded://lod/lantern.glb";
    let path = std::path::Path::new("lod/lantern.glb");
    world.resource::<EmbeddedAssetRegistry>().insert_asset(
        path.to_owned(),
        path,
        include_bytes!("lantern.glb").as_slice(),
    );
    let server = world.resource::<AssetServer>();
    let texture = server.load(GltfAssetLabel::Texture(0).from_asset(URI));
    let meshes = [0, 1]
        .map(|mesh| server.load(GltfAssetLabel::Primitive { mesh, primitive: 0 }.from_asset(URI)));
    let material = world
        .resource_mut::<Assets<SceneMaterial>>()
        .add(crate::gltf_scene_material(
            &StandardMaterial {
                base_color_texture: Some(texture),
                perceptual_roughness: 0.66,
                double_sided: true,
                cull_mode: None,
                ..default()
            },
            crate::SceneBound::new_unbounded(),
        ));
    let [fine, coarse] = meshes.map(|mesh| {
        world
            .spawn((
                Mesh3d(mesh),
                MeshMaterial3d(material.clone()),
                MeshTag(crate::SCENE_MATERIAL_NO_DITHERING_MESH_TAG),
                Transform::from_rotation(Quat::from_rotation_x(0.18)),
            ))
            .id()
    });
    world
        .spawn((
            ExampleLantern,
            Transform::from_translation(position),
            LodGroup::new(2., [Lod::new(0.55, [fine]), Lod::new(0., [coarse])]),
        ))
        .add_children(&[fine, coarse])
        .id()
}
