// Prepass fragment stage of the landscape trees, bushes and stones: bevy's standard prepass with
// the camera-to-player dither of the main pass (soft_shadows.wgsl). Both passes discard the same
// pixels, so the depth written here doesn't hide what the main pass shows through the holes.
#import bevy_pbr::{
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions,
    pbr_prepass_functions,
    prepass_io::{VertexOutput, FragmentOutput},
}
#import "embedded://shaders/bound_material_effect.wgsl"::discard_dither

#ifdef PREPASS_FRAGMENT
@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) is_front: bool) -> FragmentOutput {
#else
@fragment
fn fragment(in: VertexOutput) {
#endif
#ifdef VISIBILITY_RANGE_DITHER
    pbr_functions::visibility_range_dither(in.position, in.visibility_range_dither);
#endif
    // the shadow views have no focus, so the shadows stay whole
    discard_dither(in.position.xy, in.world_position.xyz, view.user_value, 0.0, vec3(0.0), false);
    pbr_prepass_functions::prepass_alpha_discard(in);

#ifdef PREPASS_FRAGMENT
    var out: FragmentOutput;
#ifdef UNCLIPPED_DEPTH_ORTHO_EMULATION
    out.frag_depth = in.unclipped_depth;
#endif
#ifdef NORMAL_PREPASS
    // the normal-mapped normal, as bevy's standard prepass writes it
    let pbr_input = pbr_input_from_standard_material(in, is_front);
    out.normal = vec4(pbr_input.N * 0.5 + vec3(0.5), 1.0);
#endif
#ifdef MOTION_VECTOR_PREPASS
    out.motion_vector = pbr_prepass_functions::calculate_motion_vector(in.world_position, in.previous_world_position);
#endif
    return out;
#endif
}
