//! A changing threshold per group, shared by every draw in its fade.
//! Only entering or leaving a fade changes the mesh tags.
use super::*;

// 1..=509 are inline thresholds (rank or gap between ranks). Above that,
// address the words following the 64x64 tile at binding 104.
pub(super) const FIRST_SLOT: u32 = 512;
pub(crate) const SLOT_COUNT: usize = 4096;

#[derive(Default, Resource)]
pub(super) struct Fades {
    slots: HashMap<Entity, (usize, usize)>, // word index, finer level
    free: Vec<usize>,
    bytes: Vec<u8>,
}

fn threshold(weight: f32) -> u32 {
    (weight.clamp(0.001, 0.999) * 65535.) as u32
}

impl Fades {
    pub(super) fn release(&mut self, owner: Entity) {
        if let Some((slot, _)) = self.slots.remove(&owner) {
            self.free.push(slot);
        }
    }

    /// Returns true when draw visibility or tags need updating. A weight-only
    /// change goes straight to the GPU without marking the meshes changed.
    pub(super) fn update(&mut self, owner: Entity, state: LodState) -> bool {
        let LodState::Fading { fine, fine_weight } = state else {
            self.release(owner);
            return true;
        };
        if cfg!(feature = "webgl2") {
            return true;
        }
        let (slot, redraw) = if let Some((slot, previous)) = self.slots.get_mut(&owner) {
            (*slot, std::mem::replace(previous, fine) != fine)
        } else {
            let slot = if let Some(slot) = self.free.pop() {
                slot
            } else {
                let slot = self.bytes.len() / 4;
                if slot == SLOT_COUNT {
                    return true;
                }
                self.bytes.extend([0; 4]);
                slot
            };
            self.slots.insert(owner, (slot, fine));
            (slot, true)
        };
        self.bytes[slot * 4..slot * 4 + 4].copy_from_slice(&threshold(fine_weight).to_le_bytes());
        redraw
    }

    pub(super) fn bits(&self, owner: Entity, weight: f32) -> u32 {
        let packed = if cfg!(feature = "webgl2") {
            threshold(weight)
        } else if let Some(&(slot, _)) = self.slots.get(&owner) {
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
            Self(if fades.slots.is_empty() {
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
    let mut fades = Fades::default();
    let state = LodState::Fading {
        fine: 0,
        fine_weight: 0.5,
    };
    for i in 0..SLOT_COUNT {
        assert!(fades.update(Entity::from_raw(i as u32), state));
    }
    let overflow = Entity::from_raw(SLOT_COUNT as u32);
    assert!(fades.update(overflow, state));
    for rank in 1..255 {
        for delta in [-1, 0, 1] {
            let weight = ((rank * 257 + delta) as f32 + 0.25) / 65535.;
            let code = fades.bits(overflow, weight) >> SHIFT;
            assert_eq!(code, (rank * 2 + delta) as u32);
        }
    }
    fades.release(Entity::from_raw(0));
    assert!(fades.update(overflow, state));
    assert_eq!(fades.bits(overflow, 0.5), FIRST_SLOT << SHIFT);
    assert!(!fades.update(overflow, state));
}
