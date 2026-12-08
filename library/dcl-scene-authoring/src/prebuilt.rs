//! Shared prebuilt SDK runtime chunk contracts used by `dcl-scene-cli` and
//! `dcl-scene-build` so both builders agree on the smart-item registry keys
//! and verify installed prebuilt chunks against `registry.json`.

use serde_json::Value;

/// What the *smart-item* chunk publishes, on top of the core registry.
///
/// `~sdk/script-utils` is deliberately in both lists. The core chunk carries
/// the no-op stub (`_initializeScripts` does nothing); the smart chunk carries
/// the real `runScripts` runtime and must shadow it. That shadowing is what the
/// loader's later-chunk-wins overlay exists for — without it a smart-item scene
/// loads the smart chunk and still never runs a script.
pub const SMART_REGISTRY_KEYS: &[&str] = &[
    "@dcl/asset-packs",
    "@dcl/asset-packs/dist/scene-entrypoint",
    // The modules that the scripts of the catalogue items import. A script
    // shares their state with the item runtime, so the scene chunk cannot
    // hold a second copy.
    "@dcl/asset-packs/dist/admin-toolkit-ui",
    "@dcl/asset-packs/dist/admin-toolkit-ui/panel-api",
    "@dcl/asset-packs/dist/components",
    "@dcl/asset-packs/dist/definitions",
    "@dcl/asset-packs/dist/events",
    "@dcl/asset-packs/dist/helpers",
    "@dcl/asset-packs/dist/triggers",
    "~sdk/script-utils",
];

/// Parsed `node_modules/@dcl/sdk/prebuilt/registry.json`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RegistryManifest {
    pub core: Vec<String>,
    pub smart: Vec<String>,
    /// Optional hex CRC32 of `core.js`, emitted by `vendor-chunks` so callers
    /// verify chunk integrity without scraping minified JavaScript.
    pub core_crc32: Option<String>,
    /// Optional hex CRC32 of `smart.js`, emitted by `vendor-chunks`.
    pub smart_crc32: Option<String>,
}

impl RegistryManifest {
    pub fn parse(raw: &str) -> Result<Self, serde_json::Error> {
        let doc: Value = serde_json::from_str(raw)?;
        let string_list = |field: &str| -> Vec<String> {
            doc.get(field)
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default()
        };
        let opt_str = |field: &str| -> Option<String> {
            doc.get(field).and_then(Value::as_str).map(str::to_string)
        };
        Ok(Self {
            core: string_list("core"),
            smart: string_list("smart"),
            core_crc32: opt_str("coreCrc32"),
            smart_crc32: opt_str("smartCrc32"),
        })
    }
}

/// Lowercase 8-hex-digit zlib CRC32 of a prebuilt chunk's bytes.
pub fn chunk_crc32_hex(bytes: &[u8]) -> String {
    format!("{:08x}", crc32fast::hash(bytes))
}

/// Fallback check for legacy prebuilt chunks whose `registry.json` is absent
/// or carries no chunk checksum.
pub fn chunk_publishes(code: &str, spec: &str) -> bool {
    if code.contains(&format!("\"{spec}\":")) || code.contains(&format!("'{spec}':")) {
        return true;
    }
    if !spec.is_empty()
        && spec
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
    {
        return code.contains(&format!(",{spec}:"))
            || code.contains(&format!("{{{spec}:"))
            || code.contains(&format!(" {spec}:"));
    }
    false
}

/// Why a prebuilt chunk failed verification against its expected registry keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChunkCheckError {
    MissingKeys(Vec<String>),
    ChecksumMismatch { expected: String, actual: String },
}

/// Verifies that a prebuilt chunk publishes every key in `expected_keys`.
///
/// When `manifest_keys` and `manifest_crc32` come from `registry.json`, key
/// presence is checked in the manifest and chunk integrity is checked by CRC32
/// without scraping minified JavaScript. When `manifest_crc32` is absent (for
/// legacy archives or manifests written without checksums), falls back to
/// [`chunk_publishes`] on `chunk_bytes`.
pub fn verify_chunk_bytes(
    manifest_keys: Option<&[String]>,
    manifest_crc32: Option<&str>,
    chunk_bytes: &[u8],
    expected_keys: &[&str],
) -> Result<(), ChunkCheckError> {
    let mut missing: Vec<String> = Vec::new();
    if let Some(keys) = manifest_keys {
        for &key in expected_keys {
            if !keys.iter().any(|k| k == key) {
                missing.push(key.to_string());
            }
        }
    }
    if !missing.is_empty() {
        missing.sort();
        missing.dedup();
        return Err(ChunkCheckError::MissingKeys(missing));
    }

    if let Some(expected_crc) = manifest_crc32 {
        let actual = chunk_crc32_hex(chunk_bytes);
        if !actual.eq_ignore_ascii_case(expected_crc) {
            return Err(ChunkCheckError::ChecksumMismatch {
                expected: expected_crc.to_string(),
                actual,
            });
        }
        return Ok(());
    }

    let code = String::from_utf8_lossy(chunk_bytes);
    for &key in expected_keys {
        if !chunk_publishes(&code, key) {
            missing.push(key.to_string());
        }
    }
    if !missing.is_empty() {
        missing.sort();
        missing.dedup();
        return Err(ChunkCheckError::MissingKeys(missing));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_checksum_verifies_without_scraping_minified_js() {
        // Chunk bytes that do not match the legacy text heuristic at all
        // (e.g. computed keys or different minifier formatting).
        let bytes = br#"module.exports = Object.fromEntries(keys.map(k => [k, load(k)]));"#;
        let crc = chunk_crc32_hex(bytes);
        let manifest_json = serde_json::json!({
            "core": ["@dcl/sdk"],
            "smart": SMART_REGISTRY_KEYS,
            "coreCrc32": crc,
            "smartCrc32": crc,
        })
        .to_string();
        let manifest = RegistryManifest::parse(&manifest_json).unwrap();
        assert!(
            verify_chunk_bytes(
                Some(&manifest.smart),
                manifest.smart_crc32.as_deref(),
                bytes,
                SMART_REGISTRY_KEYS,
            )
            .is_ok()
        );

        let err = verify_chunk_bytes(
            Some(&manifest.smart),
            manifest.smart_crc32.as_deref(),
            b"stale bytes",
            SMART_REGISTRY_KEYS,
        )
        .unwrap_err();
        assert!(matches!(err, ChunkCheckError::ChecksumMismatch { .. }));
    }

    #[test]
    fn legacy_manifest_without_checksum_falls_back_to_chunk_publishes() {
        let manifest = RegistryManifest::parse(
            r#"{"core":["@dcl/sdk","react"],"smart":["@dcl/asset-packs"]}"#,
        )
        .unwrap();
        assert!(manifest.core_crc32.is_none());
        let good = br#"var r={"@dcl/sdk":1,react:2};"#;
        assert!(
            verify_chunk_bytes(Some(&manifest.core), None, good, &["@dcl/sdk", "react"]).is_ok()
        );
        let stale = br#"var r={"@dcl/sdk":1};"#;
        assert_eq!(
            verify_chunk_bytes(Some(&manifest.core), None, stale, &["@dcl/sdk", "react"]),
            Err(ChunkCheckError::MissingKeys(vec!["react".to_string()]))
        );
    }
}
