// from: catalyrst/crates/catalyrst-social-service/src/rest/thumbnail_signature.rs (magic-byte validation, port of upstream social-service-ea image-signature.ts #444), catalyrst/crates/catalyrst-social-service/src/rest/handlers/client/mod.rs (store_thumbnail), catalyrst/crates/catalyrst-social-service/src/rest/content_store.rs (MAX_BODY_BYTES)
//! Community thumbnails: bounded, signature-checked PNG/JPEG/GIF/WebP bytes,
//! kept in the ONE blob store under their content hash with the hash in
//! `social.community_thumbnails` (has_thumbnail on the wire = the row
//! exists). Only fixed signature bytes are inspected, no container parsing.

use bytes::Bytes;
use sqlx::PgConnection;

use crate::CommunityId;
use crate::shared::image_type::image_type;
use crate::storage::{Storage, gc};

/// Rejected before any storage or database work happens (upstream: 1KB floor).
pub const MIN_THUMBNAIL_BYTES: usize = 1024;

/// The pinned upstream fields validator accepts thumbnails up to 500 KiB.
pub const MAX_THUMBNAIL_BYTES: usize = 500 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbnailError {
    /// Fewer than [`MIN_THUMBNAIL_BYTES`] or more than [`MAX_THUMBNAIL_BYTES`].
    Size,
    UnsupportedSignature,
}

impl ThumbnailError {
    pub fn message(self) -> &'static str {
        match self {
            ThumbnailError::Size => "Thumbnail size must be between 1KB and 500KB",
            ThumbnailError::UnsupportedSignature => {
                "Thumbnail must start with a supported PNG, JPEG, GIF or WebP signature"
            }
        }
    }
}

/// Size bounds first, then signature. Callers run this before any
/// authorization or database write, so an unrecognised blob never reaches
/// the blob store.
pub fn validate_thumbnail(buffer: &[u8]) -> Result<&'static str, ThumbnailError> {
    if buffer.len() < MIN_THUMBNAIL_BYTES || buffer.len() > MAX_THUMBNAIL_BYTES {
        return Err(ThumbnailError::Size);
    }
    image_type(buffer).ok_or(ThumbnailError::UnsupportedSignature)
}

/// The blob key of a thumbnail: the same content hash the content module
/// mints for a file, so the ONE store holds it beside every other blob.
pub fn thumbnail_hash(bytes: &[u8]) -> String {
    crate::auth::hash::hash_bytes(bytes)
}

#[derive(Debug, thiserror::Error)]
pub enum StoreThumbnailError {
    #[error(transparent)]
    Store(#[from] gc::GcError),
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

impl StoreThumbnailError {
    /// The store could not acknowledge the write yet. The caller answers 503.
    pub fn busy(&self) -> bool {
        matches!(self, Self::Store(error) if error.retryable_write())
    }
}

/// Writes the bytes to the blob store, then the hash row, on the caller's
/// transaction (a create/update one carries it): the blob is stored under the
/// store lock's shared side ([`gc::store_for_row`]), held until that
/// transaction ends, so an unlink batch either ran before it or sees the row.
pub async fn store_thumbnail(
    conn: &mut PgConnection,
    storage: &Storage,
    community_id: CommunityId,
    bytes: &[u8],
) -> Result<String, StoreThumbnailError> {
    let hash = thumbnail_hash(bytes);
    gc::store_for_row(conn, storage, &hash, Bytes::copy_from_slice(bytes)).await?;
    sqlx::query(
        "INSERT INTO social.community_thumbnails (community_id, thumbnail_hash, updated_at) \
         VALUES ($1, $2, timezone('UTC', now())) \
         ON CONFLICT (community_id) DO UPDATE \
           SET thumbnail_hash = EXCLUDED.thumbnail_hash, updated_at = timezone('UTC', now())",
    )
    .bind(community_id)
    .bind(&hash)
    .execute(conn)
    .await?;
    Ok(hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";

    fn padded(prefix: &[u8], len: usize) -> Vec<u8> {
        let mut v = prefix.to_vec();
        v.resize(len.max(prefix.len()), 0x00);
        v
    }

    #[test]
    fn validate_enforces_size_and_signature() {
        assert_eq!(validate_thumbnail(PNG), Err(ThumbnailError::Size));
        let blob = padded(b"not-an-image", MIN_THUMBNAIL_BYTES);
        assert_eq!(
            validate_thumbnail(&blob),
            Err(ThumbnailError::UnsupportedSignature)
        );
        let png = padded(PNG, MIN_THUMBNAIL_BYTES);
        assert_eq!(validate_thumbnail(&png), Ok("image/png"));
        let png = padded(PNG, MAX_THUMBNAIL_BYTES + 1);
        assert_eq!(validate_thumbnail(&png), Err(ThumbnailError::Size));
    }

    #[test]
    fn the_thumbnail_hash_is_the_content_hash_of_the_bytes() {
        let png = padded(PNG, MIN_THUMBNAIL_BYTES);
        assert_eq!(thumbnail_hash(&png), crate::auth::hash::hash_bytes(&png));
        assert!(crate::auth::hash::verify_hash(&png, &thumbnail_hash(&png)));
    }
}
