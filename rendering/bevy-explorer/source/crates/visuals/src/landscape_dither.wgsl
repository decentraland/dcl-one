#import "embedded://shaders/lod_dither.wgsl"::{lod_rank, lod_reject}

// Bevy computes a signed sixteenth from the instance origin for each view. Positive
// levels fade a model out, negative levels fade an impostor in. Both compare against
// the model's remaining share. Full coverage never needs a rank lookup.
fn landscape_dither(pixel: vec2<f32>, level: i32) {
    if level == 0 {
        return;
    }
    if level <= -16 || level >= 16 {
        discard;
    }
    let coarse = level < 0;
    let remaining = select(16 - level, -level, coarse);
    let threshold = u32(remaining) * 4096u;
    if lod_reject(lod_rank(pixel), threshold, coarse) {
        discard;
    }
}
