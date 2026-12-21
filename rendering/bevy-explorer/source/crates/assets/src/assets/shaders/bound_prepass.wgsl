#import bevy_pbr::{
    prepass_bindings,
    prepass_io::{Vertex, VertexOutput, FragmentOutput},
    mesh_view_bindings::{view, previous_view_proj},
    pbr_types::STANDARD_MATERIAL_FLAGS_DOUBLE_SIDED_BIT,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_prepass_functions::prepass_alpha_discard,
    mesh_functions,
}
#import bevy_render::globals::Globals;

#import "embedded://shaders/simplex.wgsl"::simplex_noise_3d
#import "embedded://shaders/bound_material_effect.wgsl"::{camera_dither, reveal_discard}
#import "embedded://shaders/scene_bounds.wgsl"::{scene_bounds, scene_outside_amount, SCENE_DITHER_CAPSULE}

@group(0) @binding(1) var<uniform> globals: Globals;

#ifdef CROWD_RANGES
#import "embedded://shaders/scene_bounds.wgsl"::scene_cells
#import bevy_pbr::pbr_bindings as maps

fn crowd_row(id: f32, tag: u32) -> u32 {
    let index = i32(round(id));
    if index < 0 {
        let guest = (tag >> 8u) & 1023u;
        return 3000u + 12u * scene_cells.data[guest * 3u + u32(-index - 1)];
    }
    return 3000u + 12u * u32(index);
}

fn crowd_value(i: u32) -> f32 {
    return bitcast<f32>(scene_cells.data[i]);
}

fn crowd_color(i: u32) -> vec3<f32> {
    return vec3(crowd_value(i), crowd_value(i+1u), crowd_value(i+2u));
}

@group(2) @binding(102) var scene_alpha_texture: texture_2d<f32>;
@group(2) @binding(103) var scene_alpha_sampler: sampler;
fn crowd_tex(id: f32, input_uv: vec2<f32>, edge: f32) -> vec4<f32> {
    if id < 0.0 { return vec4(1.0); }
    let image_id = u32(id);
    if image_id >= 3072u {
        let item = image_id - 3072u;
        let local = clamp(select(fract(input_uv),input_uv,edge>0.5), vec2(0.5/128.0),vec2(1.0-0.5/128.0));
        let grid = vec2<f32>(textureDimensions(scene_alpha_texture,0)) / 128.0;
        let xy = vec2<f32>(f32(item % 64u), f32(item / 64u));
        return textureSampleLevel(scene_alpha_texture,scene_alpha_sampler,(xy+local)/grid,0.0);
    }
    let sheet = image_id / 1024u;
    let tile = image_id % 1024u;
    let cols = array<u32,3>(12u,16u,8u)[sheet];
    let rows = array<u32,3>(textureDimensions(maps::base_color_texture,0).y/256u,textureDimensions(maps::emissive_texture,0).y/512u,textureDimensions(maps::metallic_roughness_texture,0).y/1024u)[sheet];
    let pad = 0.5 / f32(256u << sheet);
    let uv = clamp(select(fract(input_uv),input_uv,edge>0.5),vec2(pad),vec2(1.0-pad));
    if sheet == 1u && tile >= 256u {
        let extra = tile - 256u;
        let dims = vec2<f32>(textureDimensions(maps::base_color_texture,0)) / 512.0;
        let coords = vec2<f32>(f32(extra % 6u), dims.y - 1.0 - f32(extra / 6u));
        return textureSampleLevel(maps::base_color_texture, maps::base_color_sampler, (coords + uv) / dims, 0.0);
    }
    if sheet == 2u && tile >= 64u {
        let extra = tile - 64u;
        let coords = vec2<f32>(f32(extra%3u), 2.0+f32(extra/3u));
        let dims = vec2<f32>(textureDimensions(maps::base_color_texture,0)) / 1024.0;
        return textureSampleLevel(maps::base_color_texture,maps::base_color_sampler,(coords+uv)/dims,0.0);
    }
    let st = (vec2<f32>(f32(tile%cols),f32(tile/cols)) + uv) / vec2<f32>(f32(cols),f32(rows));
    switch sheet {
        case 0u: { return textureSampleLevel(maps::base_color_texture,maps::base_color_sampler,st,0.0); }
        case 1u: { return textureSampleLevel(maps::emissive_texture,maps::emissive_sampler,st,0.0); }
        default: { return textureSampleLevel(maps::metallic_roughness_texture,maps::metallic_roughness_sampler,st,0.0); }
    }
}

fn crowd_surface(i: u32, uv: vec2<f32>) -> vec4<f32> {
    let texel = crowd_tex(crowd_value(i), uv, crowd_value(i+3u));
    var tint = vec4(crowd_color(i+4u),crowd_value(i+7u));
    if crowd_value(i+1u) >= 0.0 {
        let mask = crowd_tex(crowd_value(i+1u), uv, 1.0);
        tint = mix(tint, vec4(1.0), mask.r * mask.a);
    }
    return texel * tint;
}
#endif

@fragment
fn fragment(
    in: VertexOutput, 
    @builtin(front_facing) is_front: bool
) 

#ifdef PREPASS_FRAGMENT
-> FragmentOutput {
    var out: FragmentOutput;
#else
{
#endif
    // Lookup the tag for the given mesh
    let mesh_tag = mesh_functions::get_tag(in.instance_index);

    if reveal_discard(mesh_tag, in.world_position.y, in.instance_index) {
        discard;
    }

#ifdef INVERTED_SCALE
    let is_front_m = !is_front;
#else
    let is_front_m = is_front;
#endif

    camera_dither(mesh_tag, in.position.xy, in.world_position.xyz, in.instance_index, scene_bounds.base_opacity, (scene_bounds.flags & SCENE_DITHER_CAPSULE) != 0u);

#ifdef NORMAL_PREPASS
    out.normal = vec4(in.world_normal * 0.5 + vec3(0.5), 1.0);
#endif

#ifdef UNCLIPPED_DEPTH_ORTHO_EMULATION
    out.frag_depth = in.unclipped_depth;
#endif // UNCLIPPED_DEPTH_ORTHO_EMULATION

#ifdef MOTION_VECTOR_PREPASS
    let clip_position_t = view.unjittered_view_proj * in.world_position;
    let clip_position = clip_position_t.xy / clip_position_t.w;
    let previous_clip_position_t = prepass_bindings::previous_view_proj * in.previous_world_position;
    let previous_clip_position = previous_clip_position_t.xy / previous_clip_position_t.w;
    // These motion vectors are used as offsets to UV positions and are stored
    // in the range -1,1 to allow offsetting from the one corner to the
    // diagonally-opposite corner in UV coordinates, in either direction.
    // A difference between diagonally-opposite corners of clip space is in the
    // range -2,2, so this needs to be scaled by 0.5. And the V direction goes
    // down where clip space y goes up, so y needs to be flipped.
    out.motion_vector = (clip_position - previous_clip_position) * vec2(0.5, -0.5);
#endif // MOTION_VECTOR_PREPASS

#ifdef DEFERRED_PREPASS
    // There isn't any material info available for this default prepass shader so we are just writing 
    // emissive magenta out to the deferred gbuffer to be rendered by the first deferred lighting pass layer.
    // The is here so if the default prepass fragment is used for deferred magenta will be rendered, and also
    // as an example to show that a user could write to the deferred gbuffer if they were to start from this shader.
    out.deferred = vec4(0u, bevy_pbr::rgb9e5::vec3_to_rgb9e5_(vec3(1.0, 0.0, 1.0)), 0u, 0u);
    out.deferred_lighting_pass_id = 1u;
#endif

    let world_position = in.world_position.xyz;
    // check bounds
    let outside_amt = scene_outside_amount(world_position);

    var noise = 0.0;
    if outside_amt > 0.0 {
        if outside_amt < scene_bounds.distance {
            noise = simplex_noise_3d(world_position * 2.0 + globals.time * vec3(0.2, 0.16, 0.24)) * 0.5 + 0.55;
            if noise < (outside_amt - 0.125) / 2.0 {
                discard;
            }
        } else if outside_amt > 0.05 {
            discard;
        }
    }

#ifdef CROWD_RANGES
    let row = crowd_row(in.uv_b.x,mesh_tag);
    let cutoff = crowd_value(row+2u);
    if cutoff > 0.0 && crowd_surface(row,in.uv).a < cutoff { discard; }
#else
    prepass_alpha_discard(in);
#endif

#ifdef PREPASS_FRAGMENT
    return out;
#endif
}
