//! The material the imposters are drawn with: boimp's, lit as a live scene's surfaces are.

use bevy::{
    pbr::{ExtendedMaterial, MaterialExtension},
    prelude::*,
    render::render_resource::{AsBindGroup, ShaderRef},
};
#[cfg(ranked_landscape)]
use bevy::{
    pbr::{MaterialExtensionKey, MaterialExtensionPipeline, MeshPipelineKey},
    render::{
        mesh::MeshVertexBufferLayoutRef,
        render_resource::{RenderPipelineDescriptor, SpecializedMeshPipelineError},
        storage::ShaderStorageBuffer,
    },
};
use boimp::{
    bake::{ImposterBakeMaterialExtension, IMPOSTER_BAKE_HANDLE},
    Imposter,
};

pub type LitImposter = ExtendedMaterial<ImposterLight>;

/// boimp's imposter material, lit as a live scene's surfaces are and dithered over its visibility
/// range (`imposter_light.wgsl`).
#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
#[cfg_attr(not(ranked_landscape), derive(Default))]
pub struct ImposterLight {
    /// The colour `/debug_imposters` draws the imposter in, keeping its alpha; none while its
    /// alpha is 0.
    #[uniform(100)]
    pub tint: Vec4,
    /// 1 for the most blur depth of field allows, however near the imposter is, which hides how
    /// coarse a scene's bake is; 0 to focus at the baked surface's depth.
    #[uniform(100)]
    pub far_focus: u32,
    #[cfg(ranked_landscape)]
    #[storage(104, read_only, visibility(fragment))]
    lod_noise: Handle<ShaderStorageBuffer>,
}

#[cfg(ranked_landscape)]
impl Default for ImposterLight {
    fn default() -> Self {
        Self {
            tint: Vec4::ZERO,
            far_focus: 0,
            lod_noise: crate::lod_noise_buffer(),
        }
    }
}

impl ImposterLight {
    /// `imposter` drawn lit.
    pub fn material(imposter: Imposter) -> LitImposter {
        LitImposter {
            base: imposter,
            extension: Self::default(),
        }
    }
}

impl MaterialExtension for ImposterLight {
    type Base = Imposter;

    // Only the vegetation handoff uses a crossfading visibility range.
    #[cfg(ranked_landscape)]
    fn specialize(
        _pipeline: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        _layout: &MeshVertexBufferLayoutRef,
        key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if key
            .mesh_key
            .contains(MeshPipelineKey::VISIBILITY_RANGE_DITHER)
        {
            if let Some(fragment) = &mut descriptor.fragment {
                fragment.shader_defs.push("RANKED_LANDSCAPE".into());
            }
        }
        Ok(())
    }

    fn fragment_shader() -> ShaderRef {
        ShaderRef::Path("embedded://shaders/imposter_light.wgsl".into())
    }
}

/// Baked as an ingredient of a larger imposter, an imposter gives its own material properties.
impl ImposterBakeMaterialExtension for ImposterLight {
    fn imposter_fragment_shader() -> ShaderRef {
        IMPOSTER_BAKE_HANDLE.into()
    }
}

/// Draw [`LitImposter`]s, whichever plugin needs them first.
pub fn add_lit_imposter_plugin(app: &mut App) {
    #[cfg(ranked_landscape)]
    crate::init_lod_buffer(app.world_mut());
    if !app.is_plugin_added::<MaterialPlugin<LitImposter>>() {
        app.add_plugins(MaterialPlugin::<LitImposter>::default());
    }
}
