// The rank and slot helpers require the noise buffer at group 2, binding 104.
// With NO_SCENE_CELLS only the comparison is available.

// The two draws must never both discard at a rank boundary.
fn lod_reject(rank: u32, threshold: u32, coarse: bool) -> bool {
    return select(threshold < rank, rank < threshold, coarse);
}

#ifndef NO_SCENE_CELLS
// A 64 x 64 tile of packed u8 ranks followed by one u32 per animated group.
@group(2) @binding(104) var<storage, read> lod_noise: array<u32>;

fn lod_rank_byte(pixel: vec2<f32>) -> u32 {
    let texel = vec2<u32>(pixel) % vec2<u32>(64u);
    let word = lod_noise[texel.y * 16u + texel.x / 4u];
    return (word >> (8u * (texel.x % 4u))) & 255u;
}

fn lod_slot_threshold(slot: u32) -> u32 {
    return lod_noise[1024u + slot];
}
#endif
