//! The levels that a scene can load while it plays (`@dcl/sdk-commands` `readLevels`): what the
//! build gives `startLevels` of `@dcl/sdk/levels/start`. The scene reads the contents of a level
//! when it loads one.

use crate::SceneFiles;
use crate::composite_norm::write_json;
use crate::jsjson::{self, JsValue};
use crate::prebuilt::RegistryManifest;
use anyhow::{Context, Result};

/// The module of `@dcl/sdk` that starts the levels. An older SDK does not have it.
pub const LEVELS_SDK_KEY: &str = "@dcl/sdk/levels/start";
/// The module of `@dcl/asset-packs` that levels with smart items need.
pub const LEVELS_SMART_KEY: &str = "@dcl/asset-packs/dist/levels";

pub(crate) const LEVELS_DIR: &str = "assets/levels";

#[derive(Default)]
pub struct Levels {
    /// The first argument of `startLevels`, as JSON.
    pub index: String,
    /// The path of each script that levels use, as they have it, and the first level that does.
    pub scripts: Vec<(String, String)>,
    pub skipped: Vec<String>,
    count: usize,
}

impl Levels {
    /// Whether the scene has no level that it can load.
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// The levels to build into the scene: none if it has none, or if its SDK can't load them,
    /// which `skipped` then says.
    pub fn loadable(
        mut self,
        is_supported: impl FnOnce() -> bool,
        skipped: &mut Vec<String>,
    ) -> Option<Self> {
        skipped.append(&mut self.skipped);
        if self.is_empty() {
            return None;
        }
        if is_supported() {
            return Some(self);
        }
        skipped.push("the scene has levels, but can't load them while it plays: its @dcl/sdk or @dcl/asset-packs is too old for that".to_string());
        None
    }
}

/// Whether the chunks with this registry have what loads levels.
pub fn has_level_modules(manifest: &RegistryManifest) -> bool {
    manifest.core.iter().any(|key| key == LEVELS_SDK_KEY)
        && manifest.smart.iter().any(|key| key == LEVELS_SMART_KEY)
}

pub fn is_level_path(rel: &str) -> bool {
    let slug = rel
        .strip_prefix(LEVELS_DIR)
        .and_then(|rest| rest.strip_prefix('/')?.strip_suffix("/level.json"));
    slug.is_some_and(|slug| !slug.is_empty() && !slug.contains('/') && !slug.starts_with('.'))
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
            if !out.scripts.iter().any(|(known, _)| *known == script) {
                out.scripts.push((script, rel.clone()));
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
            ("src/only.ts".into(), Vec::new()),
            ("src/both.ts".into(), Vec::new()),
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
        let paths: Vec<&str> = found
            .scripts
            .iter()
            .map(|(path, _)| path.as_str())
            .collect();
        assert_eq!(paths, ["src/only.ts", "src/both.ts"]);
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
    fn a_level_goes_on_without_a_script_that_is_gone() {
        let mut files = scene();
        files.remove("src/only.ts");
        let found = scripts(&files, "/scene", Some(&levels(&files)));
        let code = entrypoint_code("index.ts", false, &found);
        assert!(!code.contains("only"), "{code}");
        assert!(
            code.contains("\"src/both.ts\": script_0_src_both"),
            "{code}"
        );
        assert_eq!(found.skipped.len(), 1);
        assert!(found.skipped[0].contains("assets/levels/tower/level.json"));
        assert!(found.skipped[0].contains("src/only.ts"));
        // (what a watching build looks at to know that the script is back)
        assert!(found.script_paths.contains(&"src/only.ts".to_string()));
    }

    #[test]
    fn scripts_whose_paths_look_alike_are_told_apart() {
        let tower = String::from_utf8(scene().remove("assets/levels/tower/level.json").unwrap());
        let tower = tower
            .unwrap()
            .replace("src/only", "src/a-b")
            .replace("src/both", "src/a_b");
        let files: BTreeMap<String, Vec<u8>> = BTreeMap::from([
            ("assets/levels/tower/level.json".into(), tower.into()),
            ("src/a-b.ts".into(), Vec::new()),
            ("src/a_b.ts".into(), Vec::new()),
        ]);
        let code = scripts(&files, "/scene", Some(&levels(&files))).levels_boot;
        assert!(code.contains("\"src/a-b.ts\": script_0_src_a_b"), "{code}");
        assert!(code.contains("\"src/a_b.ts\": script_1_src_a_b"), "{code}");
    }

    #[test]
    fn a_level_can_have_the_name_of_a_folder_that_the_walk_skips() {
        for dir in ["assets/levels/bin", "assets/levels/dist"] {
            assert!(!crate::is_pruned_path(dir), "{dir}");
            assert!(is_level_path(&format!("{dir}/level.json")));
        }
        for dir in [
            "bin",
            "assets/bin",
            "assets/levels/.git",
            "assets/levels/a/dist",
        ] {
            assert!(crate::is_pruned_path(dir), "{dir}");
        }
    }

    #[test]
    fn levels_are_left_out_of_a_scene_that_can_not_load_them() {
        let mut skipped = Vec::new();
        assert!(levels(&scene()).loadable(|| true, &mut skipped).is_some());
        assert_eq!(skipped.len(), 1, "{skipped:?}");
        assert!(levels(&scene()).loadable(|| false, &mut skipped).is_none());
        assert!(skipped.last().unwrap().contains("too old"), "{skipped:?}");
        let none = levels(&BTreeMap::new()).loadable(|| unreachable!(), &mut skipped);
        assert!(none.is_none());

        let manifest = |core: &str, smart: &str| {
            let raw = serde_json::json!({ "core": [core], "smart": [smart] }).to_string();
            RegistryManifest::parse(&raw).unwrap()
        };
        assert!(has_level_modules(&manifest(
            LEVELS_SDK_KEY,
            LEVELS_SMART_KEY
        )));
        assert!(!has_level_modules(&manifest(LEVELS_SDK_KEY, "react")));
        assert!(!has_level_modules(&manifest("react", LEVELS_SMART_KEY)));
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
