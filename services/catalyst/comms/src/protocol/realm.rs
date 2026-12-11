//! The realm-name length rule shared by Pulse's handshake and its readers.

/// Default limit, in UTF-16 code units, on a realm name a Pulse session may state.
pub const DEFAULT_MAX_REALM_LENGTH: usize = 255;

/// Whether `realm` is within `max_len` UTF-16 code units; zero means unlimited.
pub fn realm_length(realm: &str, max_len: usize) -> bool {
    max_len == 0 || realm.encode_utf16().count() <= max_len
}
