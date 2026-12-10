// The ground's colour: a splat map tiled over the world
// weights a ground texture (red) against a sand texture (green). The weights are used as stored,
// not normalised; the splat's blue and alpha channels are empty.

#ifdef GROUND_SPLAT_METRES

// one array holds the splat and both colours, a layer each (landscape_textures.rs)
@group(2) @binding(102) var ground_textures: texture_2d_array<f32>;
@group(2) @binding(103) var ground_sampler: sampler;

// the ground and sand textures repeat this many times over an 8192 m span
const DETAIL_SPAN: f32 = 8192.0;
const GROUND_TILING: f32 = 2048.0;
const SAND_TILING: f32 = 4096.0;

// `world_xz` is the bevy world position's xz. Every texture is laid with u along +x and v along
// bevy +z: with unity's z negated and its v flipped (unity's v runs up the image, bevy's down),
// that puts each texel on the same spot of the world as the reference. Takes implicit
// derivatives, so call it in uniform control flow, before any discard or branch. Returns the
// linear base colour; the ground has no detail normal, it is lit by the terrain's normal alone.
fn ground_albedo(world_xz: vec2<f32>) -> vec3<f32> {
    let splat = textureSample(
        ground_textures,
        ground_sampler,
        world_xz / f32(#{GROUND_SPLAT_METRES}),
        #{GROUND_LAYER_SPLAT},
    ).rg;
    let ground = textureSample(
        ground_textures,
        ground_sampler,
        world_xz * (GROUND_TILING / DETAIL_SPAN),
        #{GROUND_LAYER_GROUND},
    ).rgb;
    let sand = textureSample(
        ground_textures,
        ground_sampler,
        world_xz * (SAND_TILING / DETAIL_SPAN),
        #{GROUND_LAYER_SAND},
    ).rgb;
    return ground * splat.r + sand * splat.g;
}

// The colour of the grass, flower or reed rooted at `world_xz`: the
// ground and sand colours under the splat's weights, with all three textures laid at the splat's
// tiling and read at their full level. Stretched that far the colours change over metres, so the
// instances of a patch share its colour. Takes no derivatives.
fn scatter_colour(world_xz: vec2<f32>) -> vec3<f32> {
    let uv = world_xz / f32(#{GROUND_SPLAT_METRES});
    let splat = textureSampleLevel(ground_textures, ground_sampler, uv, #{GROUND_LAYER_SPLAT}, 0.0).rg;
    let ground = textureSampleLevel(ground_textures, ground_sampler, uv, #{GROUND_LAYER_GROUND}, 0.0).rgb;
    let sand = textureSampleLevel(ground_textures, ground_sampler, uv, #{GROUND_LAYER_SAND}, 0.0).rgb;
    return ground * splat.r + sand * splat.g;
}

#endif
