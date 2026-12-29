#import "embedded://shaders/scene_bounds.wgsl"::scene_cells
#import bevy_pbr::pbr_bindings as maps

// The first 1,000 triples select the face masks of each avatar. Negative
// material indices select those slots, nonnegative indices address the common
// table directly. Each material occupies 12 words, packed by Packing::build.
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


// The three BC7 sheets hold 256, 512 and 1,024 px tiles. Extra medium and
// large tiles share the first sheet. RGBA tiles occupy the fourth sheet.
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
