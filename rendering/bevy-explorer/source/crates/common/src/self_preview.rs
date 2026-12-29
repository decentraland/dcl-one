//! The self-preview session: launch options that list chosen items in the Backpack. Fixed when
//! the client starts; any list keeps the session's profile changes local and its outfits unsaved,
//! so a look made of items nobody else can load is never published.

use bevy::prelude::{Deref, Resource};
use system_api_types::SelfPreviewOptions;

/// The most values read from each launch list, invalid ones included.
const MAX_ENTRIES: usize = 50;
/// The most characters kept of an invalid value: a link's text is not trusted.
const MAX_SKIPPED_CHARS: usize = 100;

/// The session's self-preview lists, checked once at launch.
#[derive(Resource, Deref, Default, Clone, Debug, PartialEq)]
pub struct SelfPreview(pub SelfPreviewOptions);

/// Every file a builder serves for a collection sits under this path.
pub const BUILDER_STORAGE_PATH: &str = "/v1/storage/";
/// The path before a builder preview grant, which ends at the next `/`.
pub(crate) const BUILDER_GRANT_PATH: &str = "/v1/storage/preview/";

/// The base of the files a builder serves without a grant.
pub fn builder_unsigned_base(builder_api: &str) -> String {
    format!("{builder_api}{BUILDER_STORAGE_PATH}contents/")
}

/// The base of the files a builder serves under `grant`.
pub fn builder_granted_base(builder_api: &str, grant: &str) -> String {
    format!("{builder_api}{BUILDER_GRANT_PATH}{grant}/contents/")
}

const DRAFT_HASH_PREFIX: &str = "builder-preview-";
/// A hyphenated UUID's length: a draft's item id.
const ITEM_ID_LEN: usize = 36;
const NONCE_DIGITS: usize = 32;

/// A new hash for a registration of a draft: random, so it can't be guessed, and new each time, so
/// the files of an edited or recovered item get new asset paths and are read again. Its prefix is
/// reserved (`is_draft_hash`).
pub fn draft_hash(item_id: &str) -> String {
    format!(
        "{DRAFT_HASH_PREFIX}{item_id}-{}",
        uuid::Uuid::new_v4().simple()
    )
}

/// Whether `id` names a draft's registration or a scene derived from one: ids only the engine gives.
pub fn is_draft_hash(id: &str) -> bool {
    id.starts_with(DRAFT_HASH_PREFIX)
}

/// The scene a permission answer is kept for. A draft's smart wearable scene keeps its answers
/// across registrations and edits, so the random part of its hash is left out.
pub fn permission_scene(scene: &str) -> std::borrow::Cow<'_, str> {
    let stable = || {
        let rest = scene.strip_prefix(DRAFT_HASH_PREFIX)?;
        let id = rest.get(..ITEM_ID_LEN)?;
        let end = ITEM_ID_LEN + 1 + NONCE_DIGITS;
        let nonce = rest.get(ITEM_ID_LEN..end)?.strip_prefix('-')?;
        nonce
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
            .then(|| format!("{DRAFT_HASH_PREFIX}{id}{}", &rest[end..]))
    };
    stable().map_or(std::borrow::Cow::Borrowed(scene), std::borrow::Cow::Owned)
}

/// `value` as a lowercase hyphenated UUID, or `None` if it is not one.
pub fn lowercase_uuid(value: &str) -> Option<String> {
    uuid::Uuid::try_parse(value)
        .ok()
        .map(|id| id.hyphenated().to_string())
}

/// Checks one launch value, returning its normal form, or `None` to skip it.
type Check<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Whether a launch list names any value, valid or not: a list of only commas and blanks names none.
pub fn names_a_value(list: &str) -> bool {
    list.split(',').any(|value| !value.trim().is_empty())
}

/// The lists from the three launch options, each read up to [`MAX_ENTRIES`] values, with a warning
/// for each value left out. A list of only invalid values still makes the session active.
pub fn parse(
    collections: Option<&str>,
    wearables: Option<&str>,
    emotes: Option<&str>,
    wearable: Check,
    emote: Check,
) -> (SelfPreview, Vec<String>) {
    let named = |raw: &&str| names_a_value(raw);
    let collections_named = collections.as_ref().is_some_and(named);
    let (wearables, emotes) = (wearables.filter(named), emotes.filter(named));
    let mut warnings = Vec::new();
    let mut skipped = Vec::new();
    let mut split = |option: &str, raw: &str, check: Check| {
        let mut kept: Vec<String> = Vec::new();
        let values = raw.split(',').map(str::trim);
        for (i, value) in values.filter(|value| !value.is_empty()).enumerate() {
            if i == MAX_ENTRIES {
                warnings.push(format!(
                    "{option}: only the first {MAX_ENTRIES} values are read"
                ));
                break;
            }
            let Some(value) = check(value) else {
                let value: String = value.chars().take(MAX_SKIPPED_CHARS).collect();
                warnings.push(format!("{option}: {value:?} is not valid, skipped"));
                skipped.push(value);
                continue;
            };
            if !kept.contains(&value) {
                kept.push(value);
            }
        }
        kept
    };
    let builder_collections = split(
        "--self-preview-builder-collections",
        collections.unwrap_or_default(),
        &lowercase_uuid,
    );
    let wearables = wearables.map(|raw| split("--self-preview-wearables", raw, wearable));
    let emotes = emotes.map(|raw| split("--self-preview-emotes", raw, emote));
    (
        SelfPreview(SelfPreviewOptions {
            active: collections_named || wearables.is_some() || emotes.is_some(),
            builder_collections,
            wearables,
            emotes,
            skipped,
            builder_trusted: false,
        }),
        warnings,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_draft_scene_keeps_its_permissions_across_registrations() {
        let id = "8a5e2f4c-1d3b-4e6f-9a0b-2c4d6e8f0a1b";
        let scene = || format!("{}-sw-male", draft_hash(id));
        let (first, second) = (scene(), scene());
        assert_ne!(first, second);
        assert_eq!(permission_scene(&first), permission_scene(&second));
        assert_eq!(
            permission_scene(&first),
            format!("builder-preview-{id}-sw-male")
        );
        for other in [
            "bafkreiscene-sw-male",
            "builder-preview-x",
            "builder-preview-é",
        ] {
            assert_eq!(permission_scene(other), other);
        }
    }

    #[test]
    fn a_list_of_blanks_and_commas_names_no_value() {
        for blank in ["", " ", ",", " , ,"] {
            assert!(!names_a_value(blank), "{blank:?}");
        }
        assert!(names_a_value(" ,x"));
        assert!(names_a_value("not-a-urn"));
    }

    fn any(value: &str) -> Option<String> {
        Some(value.to_owned())
    }

    fn urn(value: &str) -> Option<String> {
        value.starts_with("urn:").then(|| value.to_lowercase())
    }

    fn lists(
        collections: Option<&str>,
        wearables: Option<&str>,
        emotes: Option<&str>,
    ) -> (SelfPreview, Vec<String>) {
        parse(collections, wearables, emotes, &urn, &any)
    }

    #[test]
    fn values_are_trimmed_ordered_and_empties_dropped() {
        let (preview, warnings) = lists(None, Some(" urn:b , ,urn:a,,urn:b"), Some(""));
        assert_eq!(preview.wearables.as_deref().unwrap(), ["urn:b", "urn:a"]);
        assert_eq!(preview.emotes, None);
        assert!(warnings.is_empty());
        assert!(preview.active);
        assert!(!lists(None, None, Some(" , ")).0.active);
    }

    #[test]
    fn builder_collections_alone_make_a_session() {
        let (preview, warnings) = lists(Some("0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6"), None, None);
        assert!(preview.active);
        assert_eq!(preview.builder_collections.len(), 1);
        assert!(warnings.is_empty());
    }

    #[test]
    fn a_session_of_invalid_values_alone_is_still_active() {
        let (preview, warnings) = lists(Some("not-a-uuid"), Some("x,URN:"), None);
        assert!(preview.active);
        assert!(preview.builder_collections.is_empty());
        assert_eq!(preview.wearables, Some(vec![]));
        assert_eq!(preview.emotes, None);
        assert_eq!(preview.skipped, ["not-a-uuid", "x", "URN:"]);
        assert_eq!(warnings.len(), 3);
    }

    #[test]
    fn a_collection_id_that_is_not_a_uuid_is_skipped_and_the_rest_kept() {
        let (preview, warnings) = lists(
            Some("not-a-uuid,0F5E3C8A-1B2C-4D5E-8F90-A1B2C3D4E5F6"),
            None,
            None,
        );
        assert_eq!(
            preview.builder_collections,
            ["0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6"]
        );
        assert_eq!(preview.skipped, ["not-a-uuid"]);
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("not-a-uuid"), "{warnings:?}");
    }

    #[test]
    fn each_list_is_capped() {
        let many = (0..MAX_ENTRIES + 2)
            .map(|i| format!("urn:{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let (preview, warnings) = lists(None, None, Some(&many));
        let emotes = preview.emotes.as_deref().unwrap();
        assert_eq!(emotes.len(), MAX_ENTRIES);
        assert_eq!(emotes[0], "urn:0");
        assert!(preview.skipped.is_empty());
        assert_eq!(warnings.len(), 1);
    }

    #[test]
    fn invalid_values_are_capped_cut_short_and_escaped() {
        let long = "x".repeat(MAX_SKIPPED_CHARS + 1);
        let many = format!("forged\nline,{long}{}", ",x".repeat(MAX_ENTRIES));
        let (preview, warnings) = lists(None, Some(&many), None);
        assert_eq!(preview.skipped.len(), MAX_ENTRIES);
        assert_eq!(preview.skipped[1].len(), MAX_SKIPPED_CHARS);
        assert_eq!(warnings.len(), MAX_ENTRIES + 1);
        assert!(warnings.iter().all(|warning| !warning.contains('\n')));
    }
}
