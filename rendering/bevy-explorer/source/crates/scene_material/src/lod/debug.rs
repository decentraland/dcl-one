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
                ("Active fade slots", "slots"),
                ("Inline overflows", "overflow"),
                ("Tag writes last frame", "tag_writes"),
                ("Fade endpoint writes last frame", "endpoint_writes"),
                (
                    "Peak endpoint writes (last 600 frames)",
                    "peak_endpoint_writes",
                ),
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
    /// Show each group's selection. Use alone. Distance is from the last time
    /// the selector measured the group. The camera may have moved since then.
    /// During fades, count visible renderers tagged for each level. Overlap
    /// includes levels seen by different cameras.
    #[arg(long, exclusive = true)]
    details: bool,
}

fn debug_lod(
    preview: Option<Res<common::structs::PreviewMode>>,
    mut commands: Commands,
    mut cmd: ConsoleCommand<LodCommand>,
    cameras: Query<&GlobalTransform, With<PrimaryCamera>>,
    examples: Query<Entity, With<ExampleLantern>>,
    mut settings: ResMut<LodSettings>,
    groups: Query<(
        Entity,
        &LodGroup,
        &LodState,
        &Selection,
        &FadeSlot,
        &GlobalTransform,
        &BoundRenderers,
    )>,
    visible: Query<
        (&MeshTag, &ViewVisibility),
        (With<Mesh3d>, With<MeshMaterial3d<SceneMaterial>>),
    >,
    diagnostics: Res<DiagnosticsStore>,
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
    let mut slots = 0;
    let mut details = Vec::new();
    for (id, group, state, selection, slot, root, bound) in &groups {
        match state {
            LodState::Fading { .. } => {
                blending += 1;
                slots += usize::from(!slot.inline());
            }
            LodState::Showing(i) if *i == group.levels.len() => culled += 1,
            _ => {}
        }
        if args.details {
            let tags = visible
                .iter_many(&bound.entities)
                .filter_map(|(tag, view)| view.get().then_some(tag.0));
            let mut row = describe(group, *state, selection, root, &settings, tags);
            row["entity"] = json!(id.to_string());
            details.push(row);
        }
    }
    let inline = blending - slots;
    let latest = |path: &DiagnosticPath| {
        diagnostics
            .get(path)
            .and_then(Diagnostic::value)
            .unwrap_or_default() as usize
    };
    let peak = diagnostics
        .get(&ENDPOINT_WRITES)
        .map_or(0, |d| d.values().copied().fold(0., f64::max) as usize);
    let mut report = json!({"groups": groups.iter().len(), "blending": blending, "culled": culled,
        "seconds": settings.cross_fade_animation_duration, "bias": settings.bias,
        "slots": slots, "overflow": if cfg!(feature = "webgl2") { 0 } else { inline },
        "tag_writes": latest(&TAG_WRITES), "endpoint_writes": latest(&ENDPOINT_WRITES), "peak_endpoint_writes": peak});
    if args.details {
        report["details"] = json!(details);
    }
    cmd.reply_ok(report.to_string());
}

fn describe(
    group: &LodGroup,
    state: LodState,
    selection: &Selection,
    root: &GlobalTransform,
    settings: &LodSettings,
    visible_tags: impl Iterator<Item = u32>,
) -> serde_json::Value {
    let target = selection.target;
    let reason = match state {
        LodState::Inactive => "inactive",
        _ if !group.valid(settings) || !selection.margin.valid() => "invalid",
        _ if group.forced_level.is_some() => "forced",
        _ if selection.view == View::Missing => "no_camera",
        LodState::Fading { fine, .. } if fine == target => "toward_fine",
        LodState::Fading { .. } => "toward_coarse",
        LodState::Showing(_) => "settled",
    };
    let mut row = json!({
        "target": (!matches!(state, LodState::Inactive)).then_some(target),
        "reason": reason, "margin": selection.margin.0,
    });
    if let LodState::Fading { fine_weight, .. } = state {
        let mut drawn = [0usize; 2];
        for tag in visible_tags {
            // Renderers shared by the two levels have no fade bits.
            if tag & FADE != 0 {
                drawn[usize::from(tag & COARSE != 0)] += 1;
            }
        }
        row["visible_fine"] = json!(drawn[0]);
        row["visible_coarse"] = json!(drawn[1]);
        row["overlap"] = json!(drawn[0] > 0 && drawn[1] > 0);
        row["fine_weight"] = json!(fine_weight);
    }
    if let View::Perspective(fov) = selection.view {
        if let Some((distance, _, switches)) =
            group.perspective_measurement(root, selection.origin, fov, settings)
        {
            row["evaluated_distance_m"] = json!(distance);
            row["boundaries"] = switches
                .map(|d| json!({"switch_m": d, "margin_m": selection.margin.half_width(d)}))
                .collect();
        }
    }
    row
}

#[cfg(test)]
#[test]
fn details_cannot_mix_the_last_selection_with_new_settings() {
    use clap::Parser;

    for change in ["--bias=2", "--seconds=1", "--reset", "--example"] {
        assert!(LodCommand::try_parse_from(["/debug_lod", change]).is_ok());
        let result = LodCommand::try_parse_from(["/debug_lod", change, "--details"]);
        assert!(result.is_err_and(|e| e.kind() == clap::error::ErrorKind::ArgumentConflict));
    }
    assert!(LodCommand::try_parse_from(["/debug_lod", "--details"]).is_ok());
}

#[cfg(test)]
#[test]
fn details_use_the_target_even_during_a_reversal() {
    let group = LodGroup::new(
        2.,
        [
            common::lod::Lod::new(0.5, []),
            common::lod::Lod::new(0., []),
        ],
    );
    let mut selection = Selection {
        origin: Vec3::Z * 4.,
        margin: LodHysteresis(0.25),
        view: View::Perspective(std::f32::consts::FRAC_PI_2),
        ..default()
    };
    let status = |s: &Selection| {
        describe(
            &group,
            LodState::Fading {
                fine: 0,
                fine_weight: 0.2,
            },
            s,
            &GlobalTransform::IDENTITY,
            &LodSettings::default(),
            [FADE, FADE | COARSE, 0].into_iter(),
        )
    };
    let row = status(&selection);
    assert_eq!(row["reason"], "toward_fine");
    assert_eq!(row["visible_fine"], 1);
    assert_eq!(row["visible_coarse"], 1);
    assert_eq!(row["overlap"], true);
    assert_eq!(row["evaluated_distance_m"], 4.);
    assert_eq!(
        row["boundaries"],
        json!([{"switch_m": 2., "margin_m": 0.5}])
    );
    selection.target = 1;
    assert_eq!(status(&selection)["reason"], "toward_coarse");
    let settled = describe(
        &group,
        LodState::Showing(1),
        &selection,
        &GlobalTransform::IDENTITY,
        &LodSettings::default(),
        std::iter::empty(),
    );
    for key in ["visible_fine", "visible_coarse", "overlap", "fine_weight"] {
        assert!(settled.get(key).is_none(), "{key}");
    }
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
