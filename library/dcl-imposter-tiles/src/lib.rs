//! The keys of imposter tiles. The Explorer asks a store for the tile of the key it derives from a
//! realm's scenes, and the node derives the same key before it queues a bake: both use these.

use sha2::{Digest, Sha256};

/// The key of a scene's own (level 0) imposters: the digest of its entity id. Never 0, which means
/// "no scene".
pub fn scene_key(entity_id: &str) -> u128 {
    truncated_digest(Sha256::digest(entity_id.as_bytes()).into())
}

/// The key of a larger tile: the digest of its four children's keys, 16 bytes each, in the order
/// (0, 0), (1, 0), (0, 1), (1, 1) of x and y; 0 only when all of them are. The hash must not be linear (a crc, an xor of
/// rotations): the same scene repeats across children and levels, and its contributions could then
/// cancel.
pub fn parent_key(children: [u128; 4]) -> u128 {
    if children == [0; 4] {
        return 0;
    }
    let mut hasher = Sha256::new();
    for child in children {
        hasher.update(child.to_le_bytes());
    }
    truncated_digest(hasher.finalize().into())
}

/// The first 128 bits: a forged key needs a second preimage, 2^128 tries.
fn truncated_digest(digest: [u8; 32]) -> u128 {
    let mut key = [0; 16];
    key.copy_from_slice(&digest[..16]);
    u128::from_le_bytes(key).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_parent_of_empty_children_is_empty_and_the_order_counts() {
        let (a, b) = (scene_key("a"), scene_key("b"));
        assert_eq!(parent_key([0; 4]), 0);
        assert_ne!(parent_key([a, 0, 0, 0]), parent_key([0, a, 0, 0]));
        assert_ne!(parent_key([a, b, 0, 0]), parent_key([b, a, 0, 0]));
        assert_ne!(parent_key([a; 4]), 0, "a repeated scene does not cancel");
    }
}
