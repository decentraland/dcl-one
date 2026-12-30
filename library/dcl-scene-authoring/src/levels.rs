//! The levels that a scene can load while it plays (`@dcl/sdk-commands` `readLevels`): what the
//! build gives `startLevels` of `@dcl/sdk/levels/start`. The scene reads the contents of a level
//! when it loads one.

use crate::SceneFiles;
use crate::composite_norm::write_json;
use crate::jsjson::{self, JsValue};
use anyhow::{Context, Result};

/// The module of `@dcl/sdk` that starts the levels. An older SDK does not have it.
pub const LEVELS_SDK_KEY: &str = "@dcl/sdk/levels/start";
/// The module of `@dcl/asset-packs` that levels with smart items need.
pub const LEVELS_SMART_KEY: &str = "@dcl/asset-packs/dist/levels";

#[derive(Default)]
pub struct Levels {
    /// The first argument of `startLevels`, as JSON.
    pub index: String,
    /// The paths of the scripts that levels use, as the levels have them.
    pub scripts: Vec<String>,
    pub skipped: Vec<String>,
    count: usize,
}

impl Levels {
    /// Whether the scene has no level that it can load.
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }
}

pub fn is_level_path(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    matches!(parts.as_slice(), ["assets", "levels", slug, "level.json"] if !slug.starts_with('.'))
}

/// What the editor keeps for itself in a level, which no scene has.
fn is_editor_component(name: &str) -> bool {
    name.starts_with("inspector::") || name == "composite::root"
}

/// `asset-packs::Script`, in any version.
fn is_script_component(name: &str) -> bool {
    match name.strip_prefix("asset-packs::Script") {
        Some("") => true,
        Some(rest) => rest.strip_prefix("-v").is_some_and(|version| {
            !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit())
        }),
        None => false,
    }
}

struct LevelFile {
    entry: JsValue,
    components: Vec<(String, JsValue)>,
    scripts: Vec<String>,
}

fn string(value: &JsValue, key: &str) -> Result<JsValue> {
    let text = value.get(key).filter(|text| text.as_str().is_some());
    text.cloned().with_context(|| format!("it has no {key}"))
}

fn read_level(files: &dyn SceneFiles, rel: &str) -> Result<LevelFile> {
    let raw = files.read(rel).context("not readable")?;
    let level = jsjson::parse(&String::from_utf8(raw)?)?;
    let entry = JsValue::Object(vec![
        ("id".into(), string(&level, "id")?),
        ("name".into(), string(&level, "name")?),
        ("path".into(), JsValue::String(rel.into())),
    ]);
    let Some(JsValue::Array(list)) = level.get("composite").and_then(|c| c.get("components"))
    else {
        anyhow::bail!("it has no components");
    };
    let mut components = Vec::new();
    let mut scripts = Vec::new();
    for component in list {
        let name = string(component, "name")?;
        let text = name.as_str().unwrap_or_default().to_string();
        if is_editor_component(&text) {
            continue;
        }
        if is_script_component(&text)
            && let Some(JsValue::Object(data)) = component.get("data")
        {
            for (_, entry) in data {
                let value = entry.get("json").and_then(|json| json.get("value"));
                let Some(JsValue::Array(items)) = value else {
                    continue;
                };
                let paths = items.iter().filter_map(|item| item.get("path")?.as_str());
                scripts.extend(paths.map(str::to_string));
            }
        }
        let mut fields = vec![("name".to_string(), name)];
        // The SDK has the schemas of its own components
        if !text.starts_with("core::")
            && let Some(schema) = component.get("jsonSchema")
        {
            fields.push(("jsonSchema".to_string(), schema.clone()));
        }
        components.push((text, JsValue::Object(fields)));
    }
    Ok(LevelFile {
        entry,
        components,
        scripts,
    })
}

pub fn levels(files: &dyn SceneFiles) -> Levels {
    let mut paths = files.list();
    paths.retain(|rel| is_level_path(rel));
    paths.sort();

    let mut out = Levels::default();
    let mut entries = Vec::new();
    let mut components: Vec<(String, JsValue)> = Vec::new();
    for rel in paths {
        let level = match read_level(files, &rel) {
            Ok(level) => level,
            Err(err) => {
                out.skipped.push(format!(
                    "the level {rel} can't be read, so the scene can't load it while it plays: {err:#}"
                ));
                continue;
            }
        };
        entries.push(level.entry);
        for (name, component) in level.components {
            if !components.iter().any(|(known, _)| *known == name) {
                components.push((name, component));
            }
        }
        for script in level.scripts {
            if !out.scripts.contains(&script) {
                out.scripts.push(script);
            }
        }
    }
    out.count = entries.len();
    let components = components.into_iter().map(|(_, value)| value).collect();
    let index = JsValue::Object(vec![
        ("levels".into(), JsValue::Array(entries)),
        ("components".into(), JsValue::Array(components)),
    ]);
    write_json(&index, &mut out.index);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{entrypoint_code, scripts};
    use std::collections::BTreeMap;

    fn scene() -> BTreeMap<String, Vec<u8>> {
        let tower = r#"{"format":1,"id":"id-1","name":"Tower","composite":{"version":1,"components":[
            {"name":"core::Transform","jsonSchema":{"type":"object"},"data":{}},
            {"name":"my::Thing","jsonSchema":{"z":1,"a":2},"data":{}},
            {"name":"inspector::Nodes","jsonSchema":{},"data":{}},
            {"name":"asset-packs::Script","jsonSchema":{},"data":{"513":{"json":{"value":[{"path":"src/only.ts","priority":0},{"path":"src/both.ts","priority":0}]}}}}]}}"#;
        let main = r#"{"version":1,"components":[{"name":"asset-packs::Script","jsonSchema":{"type":"object"},"data":{"600":{"json":{"value":[{"path":"src/both.ts","priority":0}]}}}}]}"#;
        BTreeMap::from([
            ("assets/levels/tower/level.json".into(), tower.into()),
            ("assets/levels/bad/level.json".into(), b"{".to_vec()),
            ("assets/levels/tower/other.json".into(), b"{}".to_vec()),
            ("assets/scene/main.composite".into(), main.into()),
        ])
    }

    #[test]
    fn indexes_what_the_scene_can_load() {
        let found = levels(&scene());
        // The order of a schema's fields is the order of the bytes of its values
        assert_eq!(
            found.index,
            r#"{"levels":[{"id":"id-1","name":"Tower","path":"assets/levels/tower/level.json"}],"components":[{"name":"core::Transform"},{"name":"my::Thing","jsonSchema":{"z":1,"a":2}},{"name":"asset-packs::Script","jsonSchema":{}}]}"#
        );
        assert_eq!(found.scripts, ["src/only.ts", "src/both.ts"]);
        assert_eq!(found.skipped.len(), 1);
        assert!(found.skipped[0].contains("assets/levels/bad/level.json"));
    }

    #[test]
    fn the_scene_gets_every_script_of_its_levels_but_starts_only_its_own() {
        let files = scene();
        let found = scripts(&files, "/scene", Some(&levels(&files)));
        assert_eq!(found.imports.matches("import * as").count(), 2);
        assert_eq!(found.argument.matches("module:").count(), 1);
        let code = entrypoint_code("index.ts", false, &found);
        assert!(code.contains("startLevels({\"levels\":["), "{code}");
        assert!(
            code.contains("\"src/only.ts\": script_1_src_only"),
            "{code}"
        );
        assert!(
            code.contains("\"src/both.ts\": script_0_src_both"),
            "{code}"
        );
        assert!(code.contains("initAssetPacks(engine, { syncEntity, levels }, players)"));
    }

    #[test]
    fn a_scene_without_levels_gets_the_same_code_as_ever() {
        let mut files = scene();
        files.retain(|path, _| !is_level_path(path));
        assert!(levels(&files).is_empty());
        let code = entrypoint_code("index.ts", true, &scripts(&files, "/scene", None));
        assert!(!code.contains("evels"), "{code}");
        assert!(code.contains("initAssetPacks(engine, { syncEntity }, players)"));
    }
}
