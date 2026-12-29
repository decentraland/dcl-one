//! Genesis City's parcels: the list decentraland's places server subtracts
//! the roads and the occupied parcels from to get the manifest's `empty`
//! (`decentraland/places` at `2269acb`, `src/__data__/AllCoordinates.json`,
//! 92,598 parcels). That list is exactly the parcels `shared::parcel` takes,
//! so it is derived from there instead of kept as a 1.1 MB file; a test pins
//! the parcels to a digest of that file's.

use crate::shared::parcel::{WORLD_BOUNDS, is_inside_world_limits};

/// A parcel, `(x, y)`; ordered by `x`, then `y`.
pub type Parcel = (i32, i32);

/// How many parcels [`parcels`] yields.
pub const PARCELS: usize = 92_598;

pub fn contains((x, y): Parcel) -> bool {
    is_inside_world_limits(x, y)
}

/// Every parcel, ascending.
pub fn parcels() -> impl Iterator<Item = Parcel> {
    let (x0, y0, x1, y1) = WORLD_BOUNDS;
    (x0..=x1)
        .flat_map(move |x| (y0..=y1).map(move |y| (x, y)))
        .filter_map(|(x, y)| Some((x.try_into().ok()?, y.try_into().ok()?)))
        .filter(|&parcel| contains(parcel))
}

/// The SHA-256 of `parcels` as `"x,y\n"` lines, in the order given.
#[cfg(test)]
pub(super) fn digest(parcels: impl Iterator<Item = Parcel>) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hash = Sha256::new();
    for (x, y) in parcels {
        hash.update(format!("{x},{y}\n"));
    }
    hex::encode(hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `AllCoordinates.json` at `decentraland/places` `2269acb`, its 92,598
    /// entries sorted by `x` then `y` and hashed as [`digest`] does.
    const PLACES_DIGEST: &str = "43f9f9bd031e6b1950fa5e8d15383072140f851906eeaf4312069591a21ade97";

    #[test]
    fn the_parcels_are_the_places_servers_coordinate_list() {
        let all: Vec<Parcel> = parcels().collect();
        assert_eq!(all.len(), PARCELS);
        assert!(all.windows(2).all(|w| w[0] < w[1]), "ascending, no repeat");
        assert_eq!(digest(all.into_iter()), PLACES_DIGEST);
    }

    #[test]
    fn membership_follows_the_city() {
        for inside in [
            (0, 0),
            (-150, -150),
            (150, 58),
            (163, 59),
            (162, 158),
            (62, 151),
        ] {
            assert!(contains(inside), "{inside:?}");
        }
        for outside in [
            (151, 58),
            (164, 59),
            (163, 144),
            (61, 151),
            (0, 159),
            (-151, 0),
        ] {
            assert!(!contains(outside), "{outside:?}");
        }
    }
}
