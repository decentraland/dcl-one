//! Where a parcel's grass blades, flowers and reeds stand, worked out on the CPU once per parcel.
//! A cell hash places the roots. World position sets patch height and width, so a parcel
//! always scatters the same way for the same density and ground.

use bevy::math::{IVec2, Vec2, Vec3};

use crate::landscape_textures::GroundGreen;

/// Metres along a parcel side.
const PARCEL_METRES: i32 = 16;
/// Instances per parcel at full density: the blade grid has one cell per metre.
pub(crate) const FULL_DENSITY: u32 = 256;
/// Width and height multipliers before the per-tuft jitter of 1–2×.
pub(super) const PATCH_SCALE_MIN: Vec3 = Vec3::new(0.78, 0.76, 0.78);
pub(super) const PATCH_SCALE_MAX: Vec3 = Vec3::new(1.22, 1.44, 1.22);
/// Flower and reed slots per parcel, on a 4 by 4 grid of 4 m cells.
const SPARSE_SLOTS: u32 = 16;
const SPARSE_AXIS: i32 = 4;
const SPARSE_CELL: i32 = PARCEL_METRES / SPARSE_AXIS;
/// Flowers grow where the ground's scatter green is below this.
const FLOWER_GREEN_BELOW: f32 = 0.08;
/// Reeds grow in the cells whose scatter green is above this, when at least two cells are.
const REED_GREEN_ABOVE: f32 = 0.1;

/// One instance: its root within the parcel, its turn and its size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Placement {
    /// Unity x/z in metres from the parcel's corner, 0 to 16.
    pub(crate) offset: Vec2,
    /// Turn about the vertical in radians, clockwise seen from above (Unity's sense).
    pub(crate) yaw: f32,
    /// Final mesh scale, including the patch size for grass.
    pub(crate) scale: Vec3,
    /// The same patch weight sets tip brightness on both cards.
    pub(crate) growth: f32,
}

/// A parcel's instances by kind.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct ScatterSet {
    pub(crate) blades: Vec<Placement>,
    pub(crate) flowers: [Vec<Placement>; 2],
    pub(crate) reeds: Vec<Placement>,
}

/// The 32-bit integer finaliser the scatter hashes with.
pub(crate) fn hash_int(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^= x >> 16;
    x
}

/// A point's hash as a value from 0 to 1, from two large primes and the finaliser.
pub(crate) fn hash(p: IVec2) -> f32 {
    let h = (p.x as u32)
        .wrapping_mul(73_856_093)
        .wrapping_add((p.y as u32).wrapping_mul(19_349_663));
    hash_int(h) as f32 * (1.0 / 4_294_967_296.0)
}

/// The rank of a cell in an ordered dither over a `size` square grid (a power of two): the
/// cells ranked below any count are spread evenly over the grid.
const fn dither_rank(x: usize, y: usize, size: usize) -> u32 {
    if size == 1 {
        return 0;
    }
    let half = size / 2;
    let quadrant = [[0, 2], [3, 1]][y / half][x / half];
    4 * dither_rank(x % half, y % half, half) + quadrant
}

/// Ranks follow the same row order as the parcel cells at every density.
const fn dither_ranks<const N: usize>(side: usize) -> [u32; N] {
    assert!(side.is_power_of_two() && side * side == N);
    let mut ranks = [0; N];
    let mut i = 0;
    while i < N {
        ranks[i] = dither_rank(i % side, i / side, side);
        i += 1;
    }
    ranks
}

/// Overlap waves of different lengths and directions across parcel boundaries.
/// Smooth the transitions between short and tall patches.
fn grass_growth(xz: Vec2) -> f32 {
    let waves = xz.dot(Vec2::new(0.83, 0.47)).sin()
        + xz.dot(Vec2::new(-0.62, 1.13)).sin()
        + 0.6 * xz.dot(Vec2::new(1.74, 1.52)).sin();
    let t = (0.5 + waves / 3.2).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// The parcel's instances at `per_parcel` blades (0 to 256). Blades stand one per metre cell,
/// jittered within it; flowers and reeds are one per 4 m cell at full density and scale down
/// with the blades, read against `ground` (none without it).
pub(crate) fn scatter(parcel: IVec2, per_parcel: u32, ground: Option<&GroundGreen>) -> ScatterSet {
    let per_parcel = per_parcel.min(FULL_DENSITY);
    let corner = parcel * PARCEL_METRES;
    let mut set = scatter_sparse(parcel, per_parcel, ground);
    set.blades.reserve_exact(per_parcel as usize);

    const RANKS: [u32; FULL_DENSITY as usize] = dither_ranks(PARCEL_METRES as usize);
    for (index, &rank) in RANKS.iter().enumerate() {
        if rank >= per_parcel {
            continue;
        }
        let index = index as i32;
        let cell = IVec2::new(index % PARCEL_METRES, index / PARCEL_METRES);
        let jitter = hash(corner + cell);
        let offset = Vec2::new(jitter, hash(-corner + cell)) + cell.as_vec2();
        let world = corner.as_vec2() + offset;
        let growth = grass_growth(world);
        let scale = PATCH_SCALE_MIN.lerp(PATCH_SCALE_MAX, growth);
        set.blades.push(Placement {
            offset,
            yaw: jitter * 2.0,
            scale: scale * (1.0 + jitter),
            growth,
        });
    }

    set
}

/// A ground texture change only moves flowers and reeds. Their density still follows
/// the blade setting, but they need none of the blade placements.
pub(super) fn scatter_sparse(
    parcel: IVec2,
    per_parcel: u32,
    ground: Option<&GroundGreen>,
) -> ScatterSet {
    let mut set = ScatterSet::default();
    let Some(ground) = ground else {
        return set;
    };
    let corner = parcel * PARCEL_METRES;
    let sparse = SPARSE_SLOTS * per_parcel.min(FULL_DENSITY) / FULL_DENSITY;
    const RANKS: [u32; SPARSE_SLOTS as usize] = dither_ranks(SPARSE_AXIS as usize);
    let slots = || {
        (0..SPARSE_SLOTS as i32)
            .map(|slot| (slot, IVec2::new(slot % SPARSE_AXIS, slot / SPARSE_AXIS)))
            .filter(move |(slot, _)| RANKS[*slot as usize] < sparse)
    };
    let green = |cell: IVec2| ground.at(corner + cell * SPARSE_CELL);

    // two flowers per non-sandy cell, each anywhere in the parcel, the second with the first's x
    // and z swapped
    for (slot, cell) in slots() {
        let grid = cell * SPARSE_CELL;
        if green(cell) >= FLOWER_GREEN_BELOW {
            continue;
        }
        let x = hash(corner + grid) * (SPARSE_CELL * SPARSE_AXIS) as f32;
        let z = hash(-corner + grid) * (SPARSE_CELL * SPARSE_AXIS) as f32;
        let yaw = hash(corner + grid) * 2.0;
        for (kind, offset) in [Vec2::new(x, z), Vec2::new(z, x)].into_iter().enumerate() {
            // the corner plus the offset plus the slot, truncated to whole metres
            let seed = (corner.as_vec2() + offset + slot as f32).as_ivec2();
            set.flowers[kind].push(Placement {
                offset,
                yaw,
                scale: Vec3::splat(1.0 + 2.0 * hash(seed)),
                growth: 0.0,
            });
        }
    }

    // reeds share the sandy cells out between the slots, in cell order
    let sandy: Vec<IVec2> = (0..SPARSE_SLOTS as i32)
        .map(|slot| IVec2::new(slot % SPARSE_AXIS, slot / SPARSE_AXIS))
        .filter(|cell| green(*cell) > REED_GREEN_ABOVE)
        .map(|cell| cell * SPARSE_CELL)
        .collect();
    if sandy.len() > 1 {
        let per_cell = SPARSE_SLOTS.div_ceil(sandy.len() as u32) as i32;
        for (slot, _) in slots() {
            let grid = sandy[(slot / per_cell) as usize];
            let seed = grid + slot;
            let jitter = Vec2::new(hash(seed), hash(-grid + slot)) * SPARSE_CELL as f32;
            set.reeds.push(Placement {
                offset: grid.as_vec2() + jitter,
                yaw: hash(seed),
                scale: Vec3::splat(1.0 + 2.0 * hash(seed)),
                growth: 0.0,
            });
        }
    }
    set
}
