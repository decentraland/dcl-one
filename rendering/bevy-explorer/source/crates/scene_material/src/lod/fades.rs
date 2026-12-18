//! A changing threshold per group, shared by every draw in its fade.
//! Only entering or leaving a fade changes the mesh tags.
use super::*;

// 1..=509 are inline thresholds (rank or gap between ranks). Above that,
// address the words following the 64x64 tile at binding 104.
pub(super) const FIRST_SLOT: u32 = 512;
pub(crate) const SLOT_COUNT: usize = 4096;

#[derive(Default, Resource)]
pub(super) struct Fades {
    free: Vec<usize>,
    bytes: Vec<u8>,
}

#[derive(Component, Default, PartialEq, Eq)]
pub(super) struct FadeSlot(Option<(usize, usize)>); // word index, finer level

pub(super) fn update_slots(
    mut fades: ResMut<Fades>,
    mut groups: Query<(&LodState, &mut FadeSlot), Changed<LodState>>,
) {
    for (state, mut slot) in &mut groups {
        if let LodState::Fading { fine, fine_weight } = *state {
            fades.update(&mut slot, fine, fine_weight);
        } else {
            fades.release(&mut slot);
        }
    }
}

fn threshold(weight: f32) -> u32 {
    (weight.clamp(0.001, 0.999) * 65535.) as u32
}

impl Fades {
    pub(super) fn release(&mut self, slot: &mut FadeSlot) {
        if let Some((index, _)) = slot.0.take() {
            self.free.push(index);
        }
    }

    fn update(&mut self, slot: &mut Mut<FadeSlot>, fine: usize, weight: f32) {
        if cfg!(feature = "webgl2") {
            return;
        }
        let index = if let Some((index, _)) = slot.0 {
            index
        } else if let Some(index) = self.free.pop() {
            index
        } else {
            let index = self.bytes.len() / 4;
            if index == SLOT_COUNT {
                warn_once!("LOD slot buffer full, using inline thresholds");
                return;
            }
            self.bytes.extend([0; 4]);
            index
        };
        slot.set_if_neq(FadeSlot(Some((index, fine))));
        self.bytes[index * 4..index * 4 + 4].copy_from_slice(&threshold(weight).to_le_bytes());
    }
}

impl FadeSlot {
    pub(super) fn inline(&self) -> bool {
        self.0.is_none()
    }
    pub(super) fn bits(&self, weight: f32) -> u32 {
        let packed = if cfg!(feature = "webgl2") {
            threshold(weight)
        } else if let Some((slot, _)) = self.0 {
            FIRST_SLOT + slot as u32
        } else {
            // Overflow keeps exactly the same blue-noise comparisons, even
            // at ties. Even codes are ranks, odd codes lie between ranks.
            let t = threshold(weight);
            2 * (t / 257) + u32::from(!t.is_multiple_of(257))
        };
        packed << SHIFT
    }
}

#[cfg(not(feature = "webgl2"))]
pub(super) fn install(app: &mut App) {
    use bevy::render::{
        extract_resource::{ExtractResource, ExtractResourcePlugin},
        render_asset::RenderAssets,
        renderer::RenderQueue,
        storage::GpuShaderStorageBuffer,
        Render, RenderApp, RenderSet,
    };
    #[derive(Resource)]
    struct Upload(Vec<u8>);

    impl ExtractResource for Upload {
        type Source = Fades;
        fn extract_resource(fades: &Fades) -> Self {
            Self(if fades.free.len() == fades.bytes.len() / 4 {
                Vec::new()
            } else {
                fades.bytes.clone()
            })
        }
    }
    fn upload(
        data: Res<Upload>,
        buffers: Res<RenderAssets<GpuShaderStorageBuffer>>,
        queue: Res<RenderQueue>,
    ) {
        if !data.0.is_empty() && data.is_changed() {
            if let Some(gpu) = buffers.get(&crate::LOD_NOISE) {
                queue.write_buffer(&gpu.buffer, 4096, &data.0);
            }
        }
    }
    if app.get_sub_app(RenderApp).is_some() {
        app.add_plugins(ExtractResourcePlugin::<Upload>::default());
        app.sub_app_mut(RenderApp)
            .add_systems(Render, upload.in_set(RenderSet::PrepareResources));
    }
}

#[cfg(all(test, not(feature = "webgl2")))]
#[test]
fn overflow_preserves_rank_ties_and_released_slots_are_reused() {
    let mut world = World::new();
    let owner = world.spawn(FadeSlot::default()).id();
    let mut slot = world.get_mut::<FadeSlot>(owner).unwrap();
    let mut fades = Fades {
        free: Vec::new(),
        bytes: vec![0; SLOT_COUNT * 4],
    };
    fades.update(&mut slot, 0, 0.5);
    assert!(slot.inline());
    for rank in 1..255 {
        for delta in [-1, 0, 1] {
            let weight = ((rank * 257 + delta) as f32 + 0.25) / 65535.;
            let code = slot.bits(weight) >> SHIFT;
            assert_eq!(code, (rank * 2 + delta) as u32);
        }
    }
    fades.release(&mut FadeSlot(Some((0, 0))));
    fades.update(&mut slot, 0, 0.5);
    assert_eq!(slot.bits(0.5), FIRST_SLOT << SHIFT);
}
