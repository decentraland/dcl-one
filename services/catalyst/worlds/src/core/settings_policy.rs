//! One policy for what a world setting may contain, shared by PUT
//! /world/:name/settings (which rejects violations) and the deploy path (which
//! treats them as "not expressed" so an otherwise valid deployment survives).

use crate::shared::image_type::{IMAGE_SIGNATURE_BYTES, image_type};
use catalyst_storage::Storage;

pub const VALID_RATINGS: [&str; 5] = ["RP", "E", "T", "A", "R"];
pub const TITLE_MIN_LENGTH: usize = 3;
pub const TITLE_MAX_LENGTH: usize = 100;
pub const DESCRIPTION_MIN_LENGTH: usize = 3;
pub const DESCRIPTION_MAX_LENGTH: usize = 1000;
pub const MAX_CATEGORIES: usize = 20;

/// Length bounds are JS string `.length` -- UTF-16 code units -- so multi-byte
/// text measures the same on both sides of the port.
pub fn text_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS truthiness for deployer-supplied JSON: `false`, `null`, `0`/`-0` and
/// `""` are falsy; everything else (objects, arrays, non-empty strings, other
/// numbers) is truthy.
pub fn js_truthy(v: &serde_json::Value) -> bool {
    match v {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(b) => *b,
        serde_json::Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        serde_json::Value::String(s) => !s.is_empty(),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => true,
    }
}

/// worlds.skybox_time is an INTEGER column; only a finite, integral number in
/// i32 range is storable (Number.isInteger upstream, so integral floats pass).
/// Callers refuse or drop anything else instead of wrapping, flooring, or
/// surfacing a raw cast error.
pub fn storable_skybox_time(n: f64) -> Option<i32> {
    if !n.is_finite() || n.fract() != 0.0 {
        return None;
    }
    i32::try_from(crate::shared::casts::f64_to_i64(n)).ok()
}

/// Keeps a scene's navmapThumbnail hash only when its stored bytes are one of the image
/// formats the settings endpoint accepts. Missing, unreadable and unsupported files
/// contribute no thumbnail; a failed moderation authority read remains an error.
/// Reads the signature window only.
pub async fn storable_thumbnail_hash(
    storage: &Storage,
    hash: &str,
) -> sqlx::Result<Option<String>> {
    thumbnail_from_signature(
        hash,
        storage
            .read_range(hash, 0, IMAGE_SIGNATURE_BYTES as u64 - 1)
            .await,
    )
}

/// Deployment already owns this session, including before its publication transaction.
pub async fn storable_thumbnail_hash_on(
    conn: &mut sqlx::PgConnection,
    storage: &Storage,
    hash: &str,
) -> sqlx::Result<Option<String>> {
    thumbnail_from_signature(
        hash,
        storage
            .read_range_on(conn, hash, 0, IMAGE_SIGNATURE_BYTES as u64 - 1)
            .await,
    )
}

fn thumbnail_from_signature(
    hash: &str,
    result: Result<Option<bytes::Bytes>, catalyst_storage::StorageError>,
) -> sqlx::Result<Option<String>> {
    let signature = match result {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(None),
        Err(catalyst_storage::StorageError::Authority(error)) => return Err(error),
        Err(e) => {
            tracing::warn!(hash = %hash, error = %e, "could not verify the scene thumbnail; storing the world without it");
            return Ok(None);
        }
    };
    if image_type(&signature).is_some() {
        Ok(Some(hash.to_string()))
    } else {
        tracing::info!(hash = %hash, "ignoring scene thumbnail that is not a supported image");
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_len_counts_utf16_code_units() {
        assert_eq!(text_len("abc"), 3);
        assert_eq!(text_len("\u{65E5}\u{672C}"), 2);
        assert_eq!(text_len("\u{1D11E}"), 2);
        assert_eq!(text_len(""), 0);
    }

    #[test]
    fn js_truthy_matches_javascript() {
        use serde_json::json;
        assert!(!js_truthy(&json!(false)));
        assert!(!js_truthy(&json!(null)));
        assert!(!js_truthy(&json!(0)));
        assert!(!js_truthy(&json!(-0.0)));
        assert!(!js_truthy(&json!("")));
        assert!(js_truthy(&json!(true)));
        assert!(js_truthy(&json!(1)));
        assert!(js_truthy(&json!("false")));
        assert!(js_truthy(&json!("yes")));
        assert!(js_truthy(&json!({})));
        assert!(js_truthy(&json!([])));
    }

    #[test]
    fn storable_skybox_time_requires_a_finite_integral_i32() {
        assert_eq!(storable_skybox_time(36000.0), Some(36000));
        assert_eq!(storable_skybox_time(-2147483648.0), Some(i32::MIN));
        assert_eq!(storable_skybox_time(2147483647.0), Some(i32::MAX));
        assert_eq!(storable_skybox_time(1.5), None);
        assert_eq!(storable_skybox_time(3000000000.0), None);
        assert_eq!(storable_skybox_time(-2147483649.0), None);
        assert_eq!(storable_skybox_time(f64::NAN), None);
        assert_eq!(storable_skybox_time(f64::INFINITY), None);
    }

    #[tokio::test]
    async fn storable_thumbnail_hash_checks_stored_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "worlds-thumb-policy-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let storage = Storage::from_config(&dir).await.unwrap();
        let png = bytes::Bytes::from_static(&[
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
        ]);
        let image = crate::auth::hash_bytes_v1(&png);
        storage.store(&image, png).await.unwrap();
        let html = bytes::Bytes::from_static(b"<script>alert(1)</script>");
        let not_image = crate::auth::hash_bytes_v1(&html);
        storage.store(&not_image, html).await.unwrap();
        let missing = crate::auth::hash_bytes_v1(b"missing");

        assert_eq!(
            storable_thumbnail_hash(&storage, &image)
                .await
                .unwrap()
                .as_deref(),
            Some(image.as_str())
        );
        assert_eq!(
            storable_thumbnail_hash(&storage, &not_image).await.unwrap(),
            None
        );
        assert_eq!(
            storable_thumbnail_hash(&storage, &missing).await.unwrap(),
            None
        );
        assert_eq!(
            storable_thumbnail_hash(&storage, "not a hash")
                .await
                .unwrap(),
            None
        );

        tokio::fs::remove_dir_all(&dir).await.ok();
    }
}
