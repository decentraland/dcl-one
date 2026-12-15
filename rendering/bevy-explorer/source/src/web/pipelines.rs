use bevy::{
    pbr::{
        MESH_SHADER_HANDLE, PBR_PREPASS_SHADER_HANDLE, PBR_SHADER_HANDLE, PREPASS_SHADER_HANDLE,
    },
    prelude::*,
    render::{
        render_resource::{PipelineCache, ShaderDefVal},
        Extract,
    },
};
use common::structs::WorldHold;
use imposters::{FRAGMENT_HANDLE, VERTEX_HANDLE};
use std::time::Duration;

#[derive(Resource, Default)]
pub(super) struct Lobby {
    index: usize,
    last: Option<bevy::platform::time::Instant>,
}

pub(super) fn enter(
    hold: Extract<Option<Res<WorldHold>>>,
    mut commands: Commands,
    mut cache: ResMut<PipelineCache>,
    lobby: Option<Res<Lobby>>,
) {
    if lobby.is_some() && hold.is_none() {
        commands.remove_resource::<Lobby>();
        cache.pace_pipeline_starts(Duration::from_secs(6));
    }
}

/// Resolve one built-in variant per interval on the render worker. A missing
/// import or a different graphics preset simply falls back to normal compilation.
pub(super) fn warm(mut lobby: ResMut<Lobby>, mut cache: ResMut<PipelineCache>) {
    if lobby.index >= VARIANTS.len()
        || lobby
            .last
            .is_some_and(|last| last.elapsed() < Duration::from_millis(32))
    {
        return;
    }
    let (shader, groups) = &VARIANTS[lobby.index];
    lobby.index += 1;
    lobby.last = Some(bevy::platform::time::Instant::now());
    let defs: Vec<_> = groups
        .iter()
        .flat_map(|group| group.split_ascii_whitespace())
        .map(|name| match name {
            "SCREEN_SPACE_SPECULAR_TRANSMISSION_BLUR_TAPS" => ShaderDefVal::Int(name.into(), 8),
            _ => ShaderDefVal::from(name),
        })
        .collect();
    let _ = cache.warm_shader(shader.id(), &defs);
}

// Frequent, expensive world-entry variants. Order must match Bevy specialization.
// No scene data, device objects or generated shader code are persisted.
const MESH: &str = "MESH_PIPELINE VERTEX_OUTPUT_INSTANCE_INDEX VERTEX_POSITIONS";
const TEXTURED: &str = "VERTEX_NORMALS VERTEX_UVS VERTEX_UVS_A";
const PREPASS: &str = "NORMAL_PREPASS DEPTH_PREPASS";
const PERSPECTIVE: &str = "VIEW_PROJECTION_PERSPECTIVE";
const LIGHTING: &str = "ENVIRONMENT_MAP SHADOW_FILTER_METHOD_HARDWARE_2X2 \
    SCREEN_SPACE_SPECULAR_TRANSMISSION_BLUR_TAPS";
const IMPOSTER: &str = "DISTANCE_FOG TRANSPARENT_FOCUS_OUTPUT GRID_HEMISPHERICAL";
const INDEXED: &str = "INDEXED_V2 INDEXED_V3 INDEXED_V3_12";
const SKINNED_DEPTH: &str =
    "PREPASS_PIPELINE VERTEX_OUTPUT_INSTANCE_INDEX DEPTH_PREPASS MAY_DISCARD \
    VERTEX_POSITIONS UNCLIPPED_DEPTH_ORTHO_EMULATION PREPASS_FRAGMENT VERTEX_UVS \
    VERTEX_UVS_A VERTEX_COLORS SKINNED";
const NORMAL_DEPTH: &str =
    "PREPASS_PIPELINE VERTEX_OUTPUT_INSTANCE_INDEX DEPTH_PREPASS VERTEX_POSITIONS \
    VERTEX_UVS VERTEX_UVS_A NORMAL_PREPASS NORMAL_PREPASS_OR_DEFERRED_PREPASS \
    VERTEX_NORMALS VERTEX_TANGENTS VISIBILITY_RANGE_DITHER PREPASS_FRAGMENT";

const VARIANTS: &[(Handle<Shader>, &[&str])] = &[
    (
        FRAGMENT_HANDLE,
        &[
            MESH,
            TEXTURED,
            PREPASS,
            PERSPECTIVE,
            LIGHTING,
            IMPOSTER,
            "INDEXED_V2",
        ],
    ),
    (
        VERTEX_HANDLE,
        &[
            MESH,
            TEXTURED,
            PREPASS,
            PERSPECTIVE,
            LIGHTING,
            "VISIBILITY_RANGE_DITHER",
            "DISTANCE_FOG",
            "TRANSPARENT_FOCUS_OUTPUT",
            "GRID_SPHERICAL",
        ],
    ),
    (
        VERTEX_HANDLE,
        &[MESH, PREPASS, PERSPECTIVE, LIGHTING, IMPOSTER],
    ),
    (
        PBR_SHADER_HANDLE,
        &[
            MESH,
            TEXTURED,
            PREPASS,
            "LOAD_PREPASS_NORMALS",
            PERSPECTIVE,
            LIGHTING,
            "DISTANCE_FOG",
        ],
    ),
    (
        FRAGMENT_HANDLE,
        &[MESH, PREPASS, PERSPECTIVE, LIGHTING, IMPOSTER, INDEXED],
    ),
    (
        FRAGMENT_HANDLE,
        &[
            MESH,
            TEXTURED,
            PREPASS,
            PERSPECTIVE,
            LIGHTING,
            IMPOSTER,
            INDEXED,
        ],
    ),
    (PREPASS_SHADER_HANDLE, &[SKINNED_DEPTH, "MORPH_TARGETS"]),
    (
        VERTEX_HANDLE,
        &[MESH, TEXTURED, PREPASS, PERSPECTIVE, LIGHTING, IMPOSTER],
    ),
    (PREPASS_SHADER_HANDLE, &[SKINNED_DEPTH]),
    (
        MESH_SHADER_HANDLE,
        &[
            MESH,
            TEXTURED,
            "SKINNED",
            PREPASS,
            "LOAD_PREPASS_NORMALS",
            PERSPECTIVE,
            "MAY_DISCARD",
            LIGHTING,
            "DISTANCE_FOG",
        ],
    ),
    (PREPASS_SHADER_HANDLE, &[NORMAL_DEPTH]),
    (
        PBR_PREPASS_SHADER_HANDLE,
        &[
            NORMAL_DEPTH,
            "STANDARD_MATERIAL_NORMAL_MAP",
            "LANDSCAPE_STONE",
        ],
    ),
];
