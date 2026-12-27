//! What the entity file of a new deployment may take, in one place: its bytes
//! by entity type, and the memory its JSON takes once read. `POST /entities`,
//! the partial uploads and the world deploys read a new entity file through
//! here. Synced entities keep the network's rules.

use serde::Deserialize;
use serde::de::{Deserializer, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::Value;

use super::entity::{ContentMapping, Entity, EntityType};
use crate::shared::casts::len_u64;

/// The largest entity file of any type, a scene's: upstream's cap on the
/// partial path. 25,000 files with long names and every parcel of the map
/// take about half of it.
pub const MAX_ENTITY_FILE_BYTES: usize = 10 * 1024 * 1024;

/// The most memory the JSON of an entity file of any type may take, a
/// scene's: twice what the largest scene the rules allow takes.
pub const MAX_PARSED_BYTES: u64 = 64 * 1024 * 1024;

/// The entity file's bytes and the memory of what is kept of it ([`Kept`]), by type. Profiles are
/// mostly under 5 KB, but one lists every address its owner muted, and may reach half a megabyte.
fn limits(entity_type: EntityType) -> (usize, u64) {
    const KIB: usize = 1024;
    const MIB: u64 = 1024 * 1024;
    match entity_type {
        EntityType::Scene => (MAX_ENTITY_FILE_BYTES, MAX_PARSED_BYTES),
        EntityType::Wearable | EntityType::Emote => (1024 * KIB, 16 * MIB),
        EntityType::Outfits => (512 * KIB, 8 * MIB),
        EntityType::Profile => (2048 * KIB, 5 * MIB),
        EntityType::Store => (256 * KIB, 2 * MIB),
    }
}

/// The most avatars of a new profile: the clients write and read one.
pub(crate) const MAX_AVATARS: usize = 10;

/// What each stored profile of one read may take. Read alone, twice a new profile's limits, as a
/// peer may have taken a larger one; read with others, its share of the read's total.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StoredProfileLimits {
    /// The bytes of its metadata column.
    pub(crate) text: usize,
    /// The memory of that column's JSON.
    parsed: u64,
}

impl StoredProfileLimits {
    /// For a read of `asked` ids, pointers or page entries.
    pub(crate) fn of(asked: usize) -> Self {
        const MIB: usize = 1024 * 1024;
        let asked = asked.max(1);
        Self {
            text: (128 * MIB / asked).min(4 * MIB),
            parsed: len_u64((320 * MIB / asked).min(10 * MIB)),
        }
    }

    /// A stored profile's metadata column as JSON; `None` past the limits.
    pub(crate) fn metadata(self, json: &str) -> Result<Option<Value>, serde_json::Error> {
        if json.len() > self.text
            || (most_parsed_bytes(json.len()) > self.parsed
                && parsed_bytes(json.as_bytes())? > self.parsed)
        {
            return Ok(None);
        }
        let stored: Value = serde_json::from_str(json)?;
        let avatars = stored.pointer("/v/avatars").and_then(Value::as_array);
        Ok((avatars.map_or(0, Vec::len) <= 2 * MAX_AVATARS).then_some(stored))
    }
}

/// The memory an entity file of `len` bytes holds while it is deployed: the
/// file, and its JSON up to three times, as staged, as validated and as stored.
pub(crate) fn deploy_heap(len: u64, parsed: u64) -> u64 {
    len + 3 * parsed
}

/// Why the entity file of a new deployment was not read.
#[derive(Debug)]
pub enum Unread {
    /// Not the JSON of an entity.
    Unparsable(serde_json::Error),
    /// Past a limit: the message to answer.
    TooLarge(String),
}

impl Unread {
    /// The error `POST /entities` answers: upstream's bare sentence for a
    /// file that does not parse, the parser's text logged.
    pub(crate) fn answer(self, entity_id: &str) -> String {
        match self {
            Self::Unparsable(error) => {
                tracing::info!(entity_id, %error, "deployment refused: unparsable entity file");
                "There was a problem parsing the entity".to_string()
            }
            Self::TooLarge(message) => message,
        }
    }
}

/// The entity of a new deployment's file, within the limits of its type.
pub fn read_new_entity(bytes: &[u8]) -> Result<Entity, Unread> {
    read_counted_entity(bytes, parsed_within_limits(bytes)?)
}

/// [`read_new_entity`] of a file whose [`parsed_within_limits`] is `parsed`.
pub(crate) fn read_counted_entity(bytes: &[u8], parsed: u64) -> Result<Entity, Unread> {
    let entity: Entity = serde_json::from_slice(bytes).map_err(Unread::Unparsable)?;
    let (max_bytes, max_parsed) = limits(entity.entity_type);
    if bytes.len() > max_bytes {
        return Err(Unread::TooLarge(too_large(bytes.len() as u64, max_bytes)));
    }
    if parsed > max_parsed {
        return Err(Unread::TooLarge(too_many_values(max_parsed)));
    }
    Ok(entity)
}

/// The fields of [`Entity`], in its order for a file that is an array, each counted in place of
/// being kept. As there, what else a file or a content entry holds is skipped.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Kept {
    id: Parsed,
    #[serde(rename = "type")]
    entity_type: Parsed,
    pointers: Parsed,
    timestamp: Parsed,
    #[serde(deserialize_with = "kept_files")]
    content: Parsed,
    version: Parsed,
    metadata: Parsed,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct KeptFile {
    file: Parsed,
    hash: Parsed,
}

fn kept_files<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Parsed, D::Error> {
    struct Files;
    impl<'de> Visitor<'de> for Files {
        type Value = Parsed;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a sequence")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Parsed, A::Error> {
            let (mut heap, mut files) = (0, 0u64);
            while let Some(KeptFile { file, hash }) = seq.next_element()? {
                heap += file.0 + hash.0;
                files += 1;
            }
            Ok(Parsed(
                heap + slots(files) * size_of::<ContentMapping>() as u64,
            ))
        }
    }
    deserializer.deserialize_seq(Files)
}

impl Kept {
    fn bytes(&self) -> u64 {
        [
            &self.id,
            &self.entity_type,
            &self.pointers,
            &self.timestamp,
            &self.content,
            &self.version,
            &self.metadata,
        ]
        .into_iter()
        .map(|parsed| parsed.0)
        .sum()
    }
}

/// The memory the entity of a new deployment's file takes, within the limits any type has.
pub fn parsed_within_limits(bytes: &[u8]) -> Result<u64, Unread> {
    if bytes.len() > MAX_ENTITY_FILE_BYTES {
        return Err(Unread::TooLarge(too_large(
            bytes.len() as u64,
            MAX_ENTITY_FILE_BYTES,
        )));
    }
    let kept: Kept = serde_json::from_slice(bytes).map_err(Unread::Unparsable)?;
    let parsed = kept.bytes();
    if parsed > MAX_PARSED_BYTES {
        return Err(Unread::TooLarge(too_many_values(MAX_PARSED_BYTES)));
    }
    Ok(parsed)
}

/// The answer to an entity file of `len` bytes where `max` are taken.
pub(crate) fn too_large(len: u64, max: usize) -> String {
    format!("The entity file is too large ({len} bytes, max {max}).")
}

/// The answer to an entity file past `max` bytes once parsed.
pub fn too_many_values(max: u64) -> String {
    format!("The entity file holds too many values (more than {max} bytes once parsed).")
}

/// The memory a [`Value`] of `json` takes, counted without building it; the
/// errors are the ones reading that `Value` gives.
pub fn parsed_bytes(json: &[u8]) -> Result<u64, serde_json::Error> {
    let Parsed(heap) = serde_json::from_slice(json)?;
    Ok(VALUE_BYTES + heap)
}

/// The most [`parsed_bytes`] counts in `len` bytes: an object of one entry takes a map node for
/// at least five of them.
fn most_parsed_bytes(len: usize) -> u64 {
    VALUE_BYTES + len_u64(len) * MAP_NODE_BYTES / 5
}

/// The heap of a JSON value read as a [`Value`]: each string's text, each
/// array's slots and each object's map nodes, as the allocator rounds them.
#[derive(Default)]
struct Parsed(u64);

const VALUE_BYTES: u64 = size_of::<Value>() as u64;
/// A `BTreeMap` node: 11 keys and values with its links.
const MAP_NODE_BYTES: u64 = 11 * (size_of::<String>() as u64 + VALUE_BYTES) + 24;

/// The slots of a `Vec` of `items` values: it starts at four and doubles.
fn slots(items: u64) -> u64 {
    match items {
        0 => 0,
        _ => items.next_power_of_two().max(4),
    }
}

impl<'de> Deserialize<'de> for Parsed {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Count;

        fn text(s: &str) -> u64 {
            (s.len() as u64).next_multiple_of(16)
        }

        impl<'de> Visitor<'de> for Count {
            type Value = Parsed;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any valid JSON value")
            }
            fn visit_unit<E>(self) -> Result<Parsed, E> {
                Ok(Parsed(0))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Parsed, E> {
                Ok(Parsed(0))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Parsed, E> {
                Ok(Parsed(0))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Parsed, E> {
                Ok(Parsed(0))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Parsed, E> {
                Ok(Parsed(0))
            }
            fn visit_str<E>(self, s: &str) -> Result<Parsed, E> {
                Ok(Parsed(text(s)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Parsed, A::Error> {
                let (mut heap, mut items) = (0, 0u64);
                while let Some(Parsed(item)) = seq.next_element()? {
                    heap += item;
                    items += 1;
                }
                Ok(Parsed(heap + slots(items) * VALUE_BYTES))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Parsed, A::Error> {
                let (mut heap, mut entries) = (0, 0u64);
                while let Some(key) = map.next_key::<String>()? {
                    if entries == 0 && key == "$serde_json::private::RawValue" {
                        // `Value` reads the JSON inside this key's string.
                        let inner: String = map.next_value()?;
                        return serde_json::from_str(&inner).map_err(A::Error::custom);
                    }
                    let Parsed(value) = map.next_value()?;
                    heap += text(&key) + value;
                    entries += 1;
                }
                // One node holds eleven entries; past them, nodes are about half full.
                let nodes = match entries {
                    0 => 0,
                    1..=11 => 1,
                    _ => 1 + entries / 5,
                };
                Ok(Parsed(heap + nodes * MAP_NODE_BYTES))
            }
        }
        deserializer.deserialize_any(Count)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn file(entity_type: &str, metadata: &Value) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "version": "v3", "type": entity_type, "pointers": ["0,0"], "timestamp": 1,
            "content": [], "metadata": metadata,
        }))
        .unwrap()
    }

    fn refusal(bytes: &[u8]) -> Option<String> {
        read_new_entity(bytes).err().map(|e| e.answer("bafyentity"))
    }

    #[test]
    fn each_type_has_a_largest_file() {
        for (entity_type, max) in [
            ("profile", 2 * 1024 * 1024),
            ("store", 256 * 1024),
            ("outfits", 512 * 1024),
            ("wearable", 1024 * 1024),
            ("emote", 1024 * 1024),
            ("scene", 10 * 1024 * 1024),
        ] {
            let empty = file(entity_type, &json!({"text": ""})).len();
            let of = |len: usize| file(entity_type, &json!({"text": "x".repeat(len - empty)}));
            assert_eq!(refusal(&of(max)), None, "{entity_type}");
            assert_eq!(
                refusal(&of(max + 1)),
                Some(format!(
                    "The entity file is too large ({} bytes, max {max}).",
                    max + 1
                )),
                "{entity_type}"
            );
        }
    }

    #[test]
    fn a_file_with_more_values_than_its_type_takes_is_refused() {
        // The slots of a list double: the first size takes less than the limit, the other more.
        for (entity_type, max, fits, past) in [
            ("profile", 5 * 1024 * 1024, 100_000, 140_000),
            ("store", 2 * 1024 * 1024, 30_000, 40_000),
        ] {
            let of = |items: usize| file(entity_type, &json!({"items": vec![0; items]}));
            assert_eq!(refusal(&of(fits)), None, "{entity_type}");
            assert_eq!(
                refusal(&of(past)),
                Some(format!(
                    "The entity file holds too many values (more than {max} bytes once parsed)."
                )),
                "{entity_type}"
            );
        }
    }

    /// Every parcel of the map and the most files an entity lists, with long names.
    #[test]
    fn the_largest_scene_fits() {
        let parcels: Vec<String> = (-150..=150)
            .flat_map(|x| (-150..=150).map(move |y| format!("{x},{y}")))
            .collect();
        let content: Vec<Value> = (0..crate::entity::MAX_CONTENT_FILES)
            .map(|i| {
                let hash = crate::auth::hash_bytes_v1(&i.to_be_bytes());
                json!({"file": format!("{i:0>120}.glb"), "hash": hash})
            })
            .collect();
        let bytes = serde_json::to_vec(&json!({
            "version": "v3", "type": "scene", "pointers": parcels, "timestamp": 1,
            "content": content,
            "metadata": {"main": "bin/index.js", "scene": {"base": "0,0", "parcels": parcels}},
        }))
        .unwrap();
        assert_eq!(refusal(&bytes), None, "{} bytes", bytes.len());
        assert!(parsed_within_limits(&bytes).unwrap() < MAX_PARSED_BYTES * 3 / 4);
    }

    /// The fields an entity does not keep are neither read nor counted.
    #[test]
    fn only_the_fields_an_entity_keeps_are_counted() {
        let hash = crate::auth::hash_bytes_v1(b"file");
        let object = |unused: &str, size: &str| {
            format!(
                r#"{{"type":"scene","pointers":["0,0"],"timestamp":1{unused},"content":[{{"file":"a","hash":"{hash}"{size}}}],"metadata":{{"a":[1]}}}}"#
            )
        };
        let positional =
            format!(r#"["","scene",["0,0"],1,[{{"file":"a","hash":"{hash}"}}],"v3",{{"a":[1]}}]"#);
        let kept = |file: &str| {
            assert_eq!(refusal(file.as_bytes()), None, "{file}");
            parsed_within_limits(file.as_bytes()).unwrap()
        };
        // The type, the pointer, the file's name and its hash; then the lists and the metadata.
        let expected = 3 * 16 + 64 + 4 * 32 + 4 * 48 + MAP_NODE_BYTES + 16 + 4 * 32;
        assert_eq!(kept(&object("", "")), expected);
        assert_eq!(
            kept(&object(
                r#","unused":[1e400,{"a":"b"}]"#,
                r#","size":1e400"#
            )),
            expected
        );
        assert_eq!(kept(&positional), expected + 16, "and the version");
    }

    #[test]
    fn a_stored_profile_is_read_within_its_share_of_the_read() {
        const KIB: usize = 1024;
        const MIB: usize = 1024 * KIB;
        // Asked for, the bytes of text and of JSON each may take, and list lengths in and out.
        for (asked, text, parsed, fits, past) in [
            (0, 4 * MIB, 10 * MIB, 260_000, 270_000),
            (1, 4 * MIB, 10 * MIB, 260_000, 270_000),
            (32, 4 * MIB, 10 * MIB, 260_000, 270_000),
            (50, 2_684_354, 6_710_886, 130_000, 140_000),
            (1000, 134_217, 335_544, 8_000, 9_000),
        ] {
            let limits = StoredProfileLimits::of(asked);
            let expected = (text, parsed as u64);
            assert_eq!((limits.text, limits.parsed), expected, "{asked}");
            let read = |metadata: &Value| limits.metadata(&metadata.to_string()).unwrap();
            let wrapper = json!({"v": ""}).to_string().len();
            for small in [
                json!({"v": "x".repeat(text - wrapper)}),
                json!({"v": vec![0; fits]}),
                json!({"v": {"avatars": vec![json!({}); 20]}}),
            ] {
                assert_eq!(read(&small), Some(small), "{asked}");
            }
            for large in [
                json!({"v": "x".repeat(text - wrapper + 1)}),
                json!({"v": vec![0; past]}),
                json!({"v": {"avatars": vec![json!({}); 21]}}),
            ] {
                assert!(read(&large).is_none(), "{asked}");
            }
        }
    }

    /// A text too short to pass a limit is not counted, so the bound holds for the densest ones.
    #[test]
    fn a_text_takes_no_more_than_its_length_allows() {
        for unit in [
            r#"{"":0}"#,
            r#"{"":{"":0}}"#,
            r#"{"a":[{}]}"#,
            "[[0]]",
            r#""a""#,
            "0",
        ] {
            for json in [
                unit.to_string(),
                format!("[{}]", [unit; 5].join(",")),
                format!("{}{unit}{}", r#"{"":"#.repeat(90), "}".repeat(90)),
            ] {
                let parsed = parsed_bytes(json.as_bytes()).unwrap();
                assert!(parsed <= most_parsed_bytes(json.len()), "{json}: {parsed}");
            }
        }
        let twelve = format!("{{{}}}", [r#""":0"#; 12].join(","));
        assert!(parsed_bytes(twelve.as_bytes()).unwrap() <= most_parsed_bytes(twelve.len()));
    }

    #[test]
    fn a_document_is_measured_by_the_tree_it_becomes() {
        let map = MAP_NODE_BYTES;
        for (json, heap) in [
            ("7", 0),
            ("null", 0),
            (r#""""#, 0),
            (r#""seventeen letters""#, 32),
            ("[]", 0),
            ("[1]", 4 * 32),
            ("[1,2,3,4,5]", 8 * 32),
            ("{}", 0),
            (r#"{"a":1,"b":"c"}"#, map + 3 * 16),
            (r#"{"a":[{"b":2.5}]}"#, 2 * map + 2 * 16 + 4 * 32),
        ] {
            assert_eq!(parsed_bytes(json.as_bytes()).unwrap(), 32 + heap, "{json}");
        }
        let twelve: serde_json::Map<String, Value> =
            (0..12).map(|i| (format!("k{i}"), json!(i))).collect();
        assert_eq!(
            parsed_bytes(&serde_json::to_vec(&twelve).unwrap()).unwrap(),
            32 + 3 * map + 12 * 16
        );
    }

    /// What cannot be read as a [`Value`] is not measured either, with the same error.
    #[test]
    fn a_document_is_measured_exactly_when_it_can_be_read() {
        let deep = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        let raw = |inner: &str| json!({"$serde_json::private::RawValue": inner}).to_string();
        for json in [
            "",
            "{",
            "[1,]",
            r#"{"a":1"#,
            r#"{"a" 1}"#,
            r#""\ud800""#,
            "01",
            "1e999",
            "tru",
            "{} {}",
            r#"{"a":1,"a":2}"#,
            "[1, 2.5, -3, true, null]",
            &deep(100),
            &deep(200),
            &raw("[1,2]"),
            &raw("[1,"),
        ] {
            assert_eq!(
                parsed_bytes(json.as_bytes()).err().map(|e| e.to_string()),
                serde_json::from_str::<Value>(json)
                    .err()
                    .map(|e| e.to_string()),
                "{json}"
            );
        }
        assert_eq!(
            parsed_bytes(raw("[1,2]").as_bytes()).unwrap(),
            parsed_bytes(b"[1,2]").unwrap()
        );
    }
}
