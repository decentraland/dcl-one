//! The keys of imposter tiles. The Explorer asks a store for the tile of the key it derives from a
//! realm's scenes, and the node derives the same key before it queues a bake: both use these.
//!
//! A key is the first 16 bytes of a SHA-256 digest, the first byte the most significant, so its 32
//! hex digits, as file names and the database write it, are the digest's first 32.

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
        hasher.update(child.to_be_bytes());
    }
    truncated_digest(hasher.finalize().into())
}

/// A key as file names and the database write it: exactly 32 lowercase hex digits, so each key has
/// one spelling.
pub fn parse_key(hex: &str) -> Option<u128> {
    let digit = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if hex.len() != 32 || !hex.bytes().all(digit) {
        return None;
    }
    u128::from_str_radix(hex, 16).ok()
}

/// The first 128 bits: a forged key needs a second preimage, 2^128 tries.
fn truncated_digest(digest: [u8; 32]) -> u128 {
    let mut key = [0; 16];
    key.copy_from_slice(&digest[..16]);
    // a digest of 16 zero bytes would read as "no scene"
    u128::from_be_bytes(key).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Computed with another SHA-256: `sha256("a")`, and that of the 64 bytes of the children.
    #[test]
    fn keys_are_the_start_of_the_digest() {
        let (a, b) = (scene_key("a"), scene_key("b"));
        assert_eq!(a, 0xca97_8112_ca1b_bdca_fac2_31b3_9a23_dc4d);
        assert_eq!(
            parent_key([a, b, 0, a]),
            0xa134_0bcd_a075_3f33_f6b0_017c_42f3_229b
        );
    }

    #[test]
    fn a_key_has_one_spelling() {
        let key = scene_key("a");
        let hex = format!("{key:032x}");
        assert_eq!(parse_key(&hex), Some(key));
        for other in [
            hex.to_uppercase(),
            hex[1..].to_owned(),
            format!("0{hex}"),
            format!("+{}", &hex[1..]),
            String::new(),
        ] {
            assert_eq!(parse_key(&other), None, "{other}");
        }
    }

    #[test]
    fn a_parent_of_empty_children_is_empty_and_the_order_counts() {
        let (a, b) = (scene_key("a"), scene_key("b"));
        assert_eq!(parent_key([0; 4]), 0);
        assert_ne!(parent_key([a, 0, 0, 0]), parent_key([0, a, 0, 0]));
        assert_ne!(parent_key([a, b, 0, 0]), parent_key([b, a, 0, 0]));
        assert_ne!(parent_key([a; 4]), 0, "a repeated scene does not cancel");
    }
}
