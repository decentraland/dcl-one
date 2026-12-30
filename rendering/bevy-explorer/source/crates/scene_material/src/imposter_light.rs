//! The material the imposters are drawn with: boimp's, lit as a live scene's surfaces are.

use bevy::{
    pbr::{ExtendedMaterial, MaterialExtension},
    prelude::*,
    render::render_resource::{AsBindGroup, ShaderRef},
};
use boimp::{
    bake::{ImposterBakeMaterialExtension, IMPOSTER_BAKE_HANDLE},
    Imposter,
};

pub type LitImposter = ExtendedMaterial<ImposterLight>;

/// boimp's imposter material, lit as a live scene's surfaces are and dithered over its visibility
/// range (`imposter_light.wgsl`).
#[derive(Asset, TypePath, AsBindGroup, Clone, Default, Debug)]
pub struct ImposterLight {
    /// The colour `/debug_imposters` draws the imposter in, keeping its alpha; none while its
    /// alpha is 0.
    #[uniform(100)]
    pub tint: Vec4,
    /// 1 for the most blur depth of field allows, however near the imposter is, which hides how
    /// coarse a scene's bake is; 0 to focus at the baked surface's depth.
    #[uniform(100)]
    pub far_focus: u32,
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
    if !app.is_plugin_added::<MaterialPlugin<LitImposter>>() {
        app.add_plugins(MaterialPlugin::<LitImposter>::default());
    }
}
