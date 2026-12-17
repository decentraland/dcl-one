//! The pictures the validator renders of a claim's items, kept in the
//! item-files tree by hash so the verdict can name them and the review
//! timeline show them ([ADR](../../../../../docs/adr/2026-12-10-wearable-validator-in-dcl-one.md)).
//!
//! A picture is a PNG of at most [`MAX_BYTES`] and [`MAX_SIDE`] pixels a
//! side. A claim takes at most [`PER_ITEM`] pictures of each item it names,
//! [`PER_CLAIM`] in all and [`CLAIM_BYTES`] together, counted under the
//! request's row lock. The bytes are stored before the transaction, as an
//! item upload stores them, and recorded in `builder.validation_pictures`
//! under the store lock's shared side once they are still stored; the record
//! is what keeps them from the collector, so a refused upload leaves bytes
//! no record names, and a request's deletion takes its records with it.

use bytes::Bytes;
use uuid::Uuid;

use crate::State;
use crate::http::ApiError;
use crate::items::upload::{lock_store_shared, store_collected, stored_failed};

/// The largest picture, in bytes.
pub const MAX_BYTES: usize = 2 << 20;
/// The longest side of a picture, in pixels.
pub const MAX_SIDE: u32 = 2048;
/// The most pictures one claim keeps of one item.
pub const PER_ITEM: usize = 8;
/// The most pictures one claim keeps.
pub const PER_CLAIM: usize = super::MAX_ITEMS * PER_ITEM;
/// The most bytes one claim's pictures hold together.
pub const CLAIM_BYTES: i64 = 128 << 20;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// A PNG's width and height from its header: the signature, then an `IHDR`
/// chunk of 13 bytes; `None` for anything else or a side out of bounds.
pub fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 33 || bytes[..8] != PNG_SIGNATURE || &bytes[8..16] != b"\0\0\0\x0dIHDR" {
        return None;
    }
    let side = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
    let (width, height) = (side(16), side(20));
    ((1..=MAX_SIDE).contains(&width) && (1..=MAX_SIDE).contains(&height)).then_some((width, height))
}

/// A picture checked as a PNG within its bounds, with its hash.
pub struct Picture {
    pub hash: String,
    bytes: Bytes,
    width: u32,
    height: u32,
}

impl Picture {
    /// `bytes` as a picture; 400 when they are not a PNG within the bounds.
    pub fn parse(bytes: Vec<u8>) -> Result<Self, ApiError> {
        if bytes.is_empty() || bytes.len() > MAX_BYTES {
            return Err(ApiError::bad_request("The picture is empty or too large")
                .with_data(serde_json::json!({ "maxBytes": MAX_BYTES })));
        }
        let (width, height) = png_dimensions(&bytes).ok_or_else(|| {
            ApiError::bad_request("The picture is not a PNG within the bounds")
                .with_data(serde_json::json!({ "maxSide": MAX_SIDE }))
        })?;
        Ok(Self {
            hash: dcl_auth::hash_bytes_v1(&bytes),
            bytes: Bytes::from(bytes),
            width,
            height,
        })
    }
}

/// Stores `picture`'s bytes in the item-files tree, with no connection or
/// lock held; done again for bytes already there it writes nothing.
pub async fn store(state: &State, picture: &Picture) -> Result<(), ApiError> {
    let blobs = &state.items.blobs;
    if blobs
        .exist(&picture.hash)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
    {
        return Ok(());
    }
    blobs
        .store(&picture.hash, picture.bytes.clone())
        .await
        .map_err(|e| stored_failed(&picture.hash, e))
}

/// Records `picture` of `item` for `claim` on `validation`, on the caller's
/// transaction: 409 unless the claim is the open request's current one
/// within its lease, 400 for an item the request doesn't name or past a
/// bound, 503 when the collector took the bytes since [`store`]. A picture
/// recorded before for the same claim and item is taken again.
pub async fn record(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    state: &State,
    validation: Uuid,
    claim: Uuid,
    item: Uuid,
    picture: &Picture,
) -> Result<(), ApiError> {
    let now = state.now().naive_utc();
    let named: Option<bool> = sqlx::query_scalar(
        "SELECT $3 = ANY(item_ids) FROM builder.validation_requests \
         WHERE id = $1 AND claim_id = $2 AND settled_at IS NULL AND lease_until >= $4 FOR UPDATE",
    )
    .bind(validation)
    .bind(claim)
    .bind(item)
    .bind(now)
    .fetch_optional(&mut **tx)
    .await?;
    match named {
        None => {
            tracing::info!(%validation, %claim, "builder validation: a picture from a claim that isn't current");
            return Err(ApiError::conflict("The claim is not current"));
        }
        Some(false) => {
            return Err(ApiError::bad_request(
                "The picture names an item the validation didn't",
            ));
        }
        Some(true) => {}
    }
    let (on_item, on_claim, bytes, known): (i64, i64, i64, bool) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE item_id = $3), count(*), COALESCE(sum(size), 0)::bigint, \
           bool_or(item_id = $3 AND hash = $4) IS TRUE \
         FROM builder.validation_pictures WHERE validation_id = $1 AND claim_id = $2",
    )
    .bind(validation)
    .bind(claim)
    .bind(item)
    .bind(&picture.hash)
    .fetch_one(&mut **tx)
    .await?;
    if known {
        return Ok(());
    }
    let size = i64::try_from(picture.bytes.len()).expect("bounded by MAX_BYTES");
    let count = |n: i64| usize::try_from(n).unwrap_or(usize::MAX);
    if count(on_item) >= PER_ITEM || count(on_claim) >= PER_CLAIM || bytes + size > CLAIM_BYTES {
        return Err(
            ApiError::bad_request("The claim holds as many pictures as it may").with_data(
                serde_json::json!({ "perItem": PER_ITEM, "perClaim": PER_CLAIM, "claimBytes": CLAIM_BYTES }),
            ),
        );
    }
    lock_store_shared(tx).await?;
    if !state
        .items
        .blobs
        .exist(&picture.hash)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
    {
        return Err(store_collected());
    }
    sqlx::query(
        "INSERT INTO builder.validation_pictures \
           (validation_id, claim_id, item_id, hash, size, width, height, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(validation)
    .bind(claim)
    .bind(item)
    .bind(&picture.hash)
    .bind(i32::try_from(size).expect("bounded by MAX_BYTES"))
    .bind(i16::try_from(picture.width).expect("bounded by MAX_SIDE"))
    .bind(i16::try_from(picture.height).expect("bounded by MAX_SIDE"))
    .bind(now)
    .execute(&mut **tx)
    .await?;
    tracing::info!(%validation, %claim, %item, hash = %picture.hash, size, "builder validation picture");
    Ok(())
}

/// The first of `named` (item, hash) that `claim` on `validation` holds no
/// picture of, read on the verdict's transaction.
pub async fn first_unheld(
    conn: &mut sqlx::PgConnection,
    validation: Uuid,
    claim: Uuid,
    named: &[(Uuid, String)],
) -> Result<Option<String>, ApiError> {
    if named.is_empty() {
        return Ok(None);
    }
    let (items, hashes): (Vec<Uuid>, Vec<String>) = named.iter().cloned().unzip();
    Ok(sqlx::query_scalar(
        "SELECT n.hash FROM unnest($3::uuid[], $4::text[]) WITH ORDINALITY AS n (item_id, hash, place) \
         WHERE NOT EXISTS (SELECT 1 FROM builder.validation_pictures p \
           WHERE p.validation_id = $1 AND p.claim_id = $2 AND p.item_id = n.item_id AND p.hash = n.hash) \
         ORDER BY n.place LIMIT 1",
    )
    .bind(validation)
    .bind(claim)
    .bind(items)
    .bind(hashes)
    .fetch_optional(conn)
    .await?)
}

/// Whether `hash` is a picture of a request of `collection`.
pub async fn of_collection(
    conn: &mut sqlx::PgConnection,
    collection: Uuid,
    hash: &str,
) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM builder.validation_pictures p \
           JOIN builder.validation_requests r ON r.id = p.validation_id \
           WHERE p.hash = $2 AND r.collection_id = $1)",
    )
    .bind(collection)
    .bind(hash)
    .fetch_one(conn)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"\0\0\0\x0dIHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        bytes
    }

    #[test]
    fn a_picture_is_a_png_header_within_its_sides() {
        assert_eq!(png_dimensions(&png(512, 512)), Some((512, 512)));
        assert_eq!(png_dimensions(&png(2048, 1)), Some((2048, 1)));
        for refused in [png(0, 512), png(512, 2049), png(4096, 4096)] {
            assert_eq!(png_dimensions(&refused), None);
        }
        let mut jpeg = png(512, 512);
        jpeg[..3].copy_from_slice(&[0xFF, 0xD8, 0xFF]);
        assert_eq!(png_dimensions(&jpeg), None);
        let mut other_chunk = png(512, 512);
        other_chunk[12..16].copy_from_slice(b"tEXt");
        assert_eq!(png_dimensions(&other_chunk), None);
        assert_eq!(png_dimensions(&png(512, 512)[..32]), None);
    }

    #[test]
    fn a_picture_is_bounded_in_bytes_and_named_by_its_hash() {
        let bytes = png(64, 64);
        let picture = Picture::parse(bytes.clone()).ok().unwrap();
        assert_eq!(picture.hash, dcl_auth::hash_bytes_v1(&bytes));
        assert!(Picture::parse(Vec::new()).is_err());
        let mut large = png(64, 64);
        large.resize(MAX_BYTES + 1, 0);
        assert!(Picture::parse(large).is_err());
        let mut largest = png(64, 64);
        largest.resize(MAX_BYTES, 0);
        assert!(Picture::parse(largest).is_ok());
    }
}
