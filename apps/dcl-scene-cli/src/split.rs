use crate::scene::Project;
use anyhow::{Context, Result};
pub use dcl_scene_authoring::{SMART_REGISTRY_KEYS, compact_loader};
use std::path::{Path, PathBuf};

const LOADER_TEMPLATE: &str = include_str!("templates/split-loader.js");
const LOADER_MARKER: &str = "__dclSceneCliChunkPath";
const MARKER_FILE: &str = "split";

/// What the *core* runtime chunk publishes.
///
/// Every specifier a later chunk may `require()` that is not `~system/*` has to
/// appear here or in [`SMART_REGISTRY_KEYS`], or the loader throws
/// "not in the sdk runtime registry" at eval time.
///
/// `@dcl/sdk/platform` and `@dcl/sdk/text-codec` are here because
/// `@dcl/asset-packs` requires both, and once the smart-item runtime lives in
/// its *own* chunk those requires cross the chunk boundary and have to be
/// served by the registry. They were invisible while asset-packs was bundled
/// into the same chunk as the SDK. Adding them also fixes the same latent
/// throw for a scene that imports either subpath directly: `scene_externals()`
/// has always externalised all of `@dcl/sdk/*`, which is broader than the
/// registry on purpose.
///
/// `@dcl/sdk/server`, the three `@dcl/sdk/network/*` subpaths and
/// `@dcl/sdk/testing/assert` are the auth-server line's public modules
/// (7.29.1-34986384248.commit-bb45080): decentraland/sdk7-test-scenes imports
/// `server`, `network/message-bus-sync` and `testing/assert` by name, and the
/// `network/events` docstring is upstream's own example import for
/// `registerMessages`/`getRoom`. Each key costs the chunk one lazy getter.
///
/// `@dcl/sdk/cast` and `@dcl/sdk/explorer-ui` are published by an SDK that has
/// them; the pinned archive has neither.
const REGISTRY_KEYS: &[&str] = &[
    "@dcl/sdk",
    "@dcl/sdk/ecs",
    "@dcl/sdk/math",
    "@dcl/sdk/react-ecs",
    "@dcl/sdk/composite-provider",
    "@dcl/sdk/observables",
    "@dcl/sdk/message-bus",
    "@dcl/sdk/players",
    "@dcl/sdk/network",
    "@dcl/sdk/network/events",
    "@dcl/sdk/network/message-bus-sync",
    "@dcl/sdk/network/binary-message-bus",
    "@dcl/sdk/server",
    "@dcl/sdk/cast",
    "@dcl/sdk/explorer-ui",
    "@dcl/sdk/ethereum-provider",
    "@dcl/sdk/platform",
    "@dcl/sdk/text-codec",
    "@dcl/sdk/testing",
    "@dcl/sdk/testing/assert",
    "@dcl/sdk/internal/Observable",
    "@dcl/ecs",
    "@dcl/ecs/dist/components",
    "@dcl/ecs/dist/components/component-number",
    "@dcl/ecs/dist/serialization/ByteBuffer",
    "@dcl/ecs/dist/systems/crdt",
    "@dcl/ecs-math",
    "@dcl/ecs-math/dist/Matrix",
    "@dcl/ecs-math/dist/Plane",
    "@dcl/react-ecs",
    "react",
    "~sdk/all-composites",
    "~sdk/script-utils",
];

/// `specifier` is a module the SDK chunk can serve: an entry some SDK build
/// has, whatever the installed one holds.
pub(crate) fn is_registry_key(specifier: &str) -> bool {
    REGISTRY_KEYS.contains(&specifier)
}

/// Wildcards for everything the *core* chunk owns. Broader than the registry on
/// purpose (design section 4): a specifier that matches here but is not a
/// registry key fails loudly in the loader instead of being silently inlined
/// into a second copy of the SDK.
const SDK_EXTERNALS: &[&str] = &[
    "@dcl/sdk",
    "@dcl/sdk/*",
    "@dcl/ecs",
    "@dcl/ecs/*",
    "@dcl/ecs-math",
    "@dcl/ecs-math/*",
    "@dcl/react-ecs",
    "@dcl/react-ecs/*",
    "react",
    "react/*",
];

pub fn smart_registry_keys() -> &'static [&'static str] {
    SMART_REGISTRY_KEYS
}

/// The installed `@dcl/asset-packs`: the scene's own, or the one inside
/// `@dcl/inspector`.
fn asset_packs_dir(project: &Project) -> Option<PathBuf> {
    project
        .node_module("@dcl/asset-packs")
        .or_else(|| project.node_module("@dcl/inspector/node_modules/@dcl/asset-packs"))
}

/// How the installed `@dcl/asset-packs` stands beside the installed `@dcl/sdk`.
/// The registry of the SDK chunk, the scene's externals and the script runtime
/// all decide from this one answer, so the build holds one copy of the package
/// or none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AssetPacks {
    /// Not installed.
    Absent,
    /// Installed at this path, and the SDK has every `@dcl/sdk/*` module it
    /// imports: it is bundled into the SDK chunk and is an external of the scene.
    Bundled(PathBuf),
    /// Installed, and it imports these `@dcl/sdk/*` modules, which the installed
    /// SDK does not have. An install can pair a current asset-packs with
    /// @dcl/sdk 7.6. The SDK chunk is built without it, and it stays an
    /// external of the scene: a scene that does not use it builds, and one that
    /// does is stopped by [`asset_packs_needs`] before its chunk is saved.
    Lacks(Vec<String>),
}

impl AssetPacks {
    pub fn bundled(&self) -> Option<&Path> {
        match self {
            AssetPacks::Bundled(packs) => Some(packs),
            AssetPacks::Absent | AssetPacks::Lacks(_) => None,
        }
    }
}

/// Whether the installed SDK has the module `key` (`@dcl/sdk/players`).
fn sdk_has(project: &Project, key: &str) -> bool {
    project.node_module(&format!("{key}.js")).is_some()
        || project.node_module(&format!("{key}/index.js")).is_some()
}

pub fn asset_packs(project: &Project) -> AssetPacks {
    let Some(packs) = asset_packs_dir(project) else {
        return AssetPacks::Absent;
    };
    // An SDK with no sources (the vendored one, whose chunk is prebuilt) has
    // no module to look for.
    if !sdk_has(project, "@dcl/sdk") {
        return AssetPacks::Bundled(packs);
    }
    let missing: Vec<String> = sdk_modules_imported(&packs)
        .into_iter()
        .filter(|module| !sdk_has(project, module))
        .collect();
    match missing.is_empty() {
        true => AssetPacks::Bundled(packs),
        false => AssetPacks::Lacks(missing),
    }
}

/// The `@dcl/sdk/*` modules the JavaScript under `packs/dist` imports, sorted:
/// 2.15 asks for `ecs` and `math`, 2.17 and later also for `platform` and
/// `text-codec`. Read once per install: the answer is kept with the time
/// `package.json` was written.
fn sdk_modules_imported(packs: &Path) -> Vec<String> {
    type Seen = (PathBuf, Option<std::time::SystemTime>, Vec<String>);
    static SEEN: std::sync::Mutex<Option<Seen>> = std::sync::Mutex::new(None);
    let written = std::fs::metadata(packs.join("package.json"))
        .and_then(|meta| meta.modified())
        .ok();
    let mut seen = SEEN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((path, at, modules)) = seen.as_ref()
        && path == packs
        && *at == written
    {
        return modules.clone();
    }
    let mut modules = std::collections::BTreeSet::new();
    let mut folders = vec![packs.join("dist")];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => {
                    if entry.file_name() != "node_modules" {
                        folders.push(path);
                    }
                }
                Ok(_) if path.extension().is_some_and(|ext| ext == "js") => {
                    if let Ok(code) = std::fs::read(&path) {
                        sdk_modules_in(&String::from_utf8_lossy(&code), &mut modules);
                    }
                }
                _ => {}
            }
        }
    }
    let modules: Vec<String> = modules.into_iter().collect();
    *seen = Some((packs.to_path_buf(), written, modules.clone()));
    modules
}

/// Adds each `@dcl/sdk/<module>` that `code` imports or requires.
fn sdk_modules_in(code: &str, modules: &mut std::collections::BTreeSet<String>) {
    const PREFIX: &str = "@dcl/sdk/";
    for (at, _) in code.match_indices(PREFIX) {
        let Some(quote) = code[..at]
            .chars()
            .next_back()
            .filter(|c| "'\"`".contains(*c))
        else {
            continue;
        };
        let before = code[..at - 1].trim_end();
        let asked = ["from", "import", "require(", "import("]
            .iter()
            .any(|word| before.ends_with(word));
        let Some(len) = code[at..].find(quote) else {
            continue;
        };
        let module = &code[at..at + len];
        let named = module[PREFIX.len()..]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_/.".contains(c));
        if asked && named && module.len() > PREFIX.len() {
            modules.insert(module.trim_end_matches(".js").to_string());
        }
    }
}

/// Stops the build of a scene that uses `@dcl/asset-packs` when the installed
/// one imports modules the installed SDK does not have: its entry cannot be
/// bundled, so the scene would start without it and throw.
pub fn asset_packs_needs(project: &Project, missing: &[String]) -> crate::ux::UserError {
    let version = |package: &str| {
        let manifest = project
            .node_module(&format!("{package}/package.json"))
            .or_else(|| {
                project.node_module(&format!(
                    "@dcl/inspector/node_modules/{package}/package.json"
                ))
            });
        manifest
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .and_then(|json| Some(format!(" {}", json.get("version")?.as_str()?)))
            .unwrap_or_default()
    };
    let missing = missing.join(", ");
    crate::ux::UserError::new(
        format!(
            "this scene uses @dcl/asset-packs{}, which needs {missing}, and the installed @dcl/sdk{} does not have it",
            version("@dcl/asset-packs"),
            version("@dcl/sdk"),
        ),
        crate::ux::TrySteps::one(format!(
            "update @dcl/sdk, and @dcl/js-runtime where package.json lists it, to a release \
             that has {missing}, then build again"
        )),
    )
}

/// react 18 ships `react/jsx-runtime`; a tree without it cannot bundle the key.
fn has_jsx_runtime(project: &Project) -> bool {
    project.node_module("react/jsx-runtime.js").is_some()
        || project
            .node_module("@dcl/react-ecs/node_modules/react/jsx-runtime.js")
            .is_some()
}

/// The `@dcl/sdk` subpaths only some SDK lines publish, whatever their version.
const OPTIONAL_SDK_KEYS: &[&str] = &[
    "@dcl/sdk/network/events",
    "@dcl/sdk/server",
    "@dcl/sdk/cast",
    "@dcl/sdk/explorer-ui",
];

/// The core chunk's keys: never the asset-packs ones, which belong to the smart
/// chunk alone so a scene without smart items stays off that +30% payload.
///
/// A key of `@dcl/sdk` is a `require` in the chunk's entry module, so it has
/// to be a module of the SDK that is installed: 7.1 has no `players`, `network`
/// or `platform`, and nothing before 7.24 has `text-codec`. A scene pinned to
/// such an SDK cannot import what its SDK lacks, so the chunk built from it
/// leaves those keys out instead of failing on them. A tree whose SDK has no
/// sources (none installed, or the vendored one, whose chunk is prebuilt)
/// keeps every key but the optional ones.
pub fn core_registry_keys(project: &Project) -> Vec<&'static str> {
    let has = |key: &str| sdk_has(project, key);
    let from_source = has("@dcl/sdk");
    let mut keys: Vec<&'static str> = REGISTRY_KEYS
        .iter()
        .copied()
        .filter(|key| match key.starts_with("@dcl/sdk/") {
            false => true,
            true if OPTIONAL_SDK_KEYS.contains(key) => has(key),
            true => !from_source || has(key),
        })
        .collect();
    if has_jsx_runtime(project) {
        keys.push("react/jsx-runtime");
    }
    keys
}

/// The keys of the single mono SDK chunk built from source — the npm flow,
/// where `@dcl/asset-packs` is in the scene's own `node_modules` and lands in
/// the same chunk as the SDK when the SDK has what it imports
/// ([`AssetPacks::Bundled`]).
///
/// The extra `@dcl/asset-packs/dist/*` script modules (admin-toolkit UI,
/// triggers, events, …) are added only when `include_script_modules` is true
/// (a scene with composite scripts), so scriptless npm-flow scenes keep their
/// smaller SDK chunk size.
pub fn registry_keys(project: &Project, include_script_modules: bool) -> Vec<&'static str> {
    let mut keys = core_registry_keys(project);
    if let AssetPacks::Bundled(packs) = asset_packs(project) {
        if include_script_modules {
            // An older `@dcl/asset-packs` has fewer of these modules.
            keys.extend(SMART_REGISTRY_KEYS.iter().copied().filter(|key| {
                key.strip_prefix("@dcl/asset-packs").is_some_and(|module| {
                    let module = packs.join(module.trim_start_matches('/'));
                    module.is_dir() || module.with_extension("js").is_file()
                })
            }));
        } else {
            keys.push("@dcl/asset-packs");
            keys.push("@dcl/asset-packs/dist/scene-entrypoint");
        }
    }
    keys
}

/// What the scene chunk leaves to the loader. `@dcl/asset-packs` is one of
/// them whenever it is installed: bundled a second time into the scene, its
/// module state (the emitters of `dist/events.js`) would be apart from the
/// copy the script runtime of the SDK chunk uses.
pub fn scene_externals(project: &Project) -> Vec<String> {
    let mut externals = smart_externals();
    externals.push("~sdk/script-utils".to_string());
    if asset_packs(project) != AssetPacks::Absent || crate::prebuilt::locate(project).is_some() {
        externals.push("@dcl/asset-packs".to_string());
        externals.push("@dcl/asset-packs/*".to_string());
    }
    externals
}

/// Externals for the *smart-item* chunk: everything the core chunk owns.
/// `~sdk/script-utils` is absent on purpose — the smart chunk has to *bundle*
/// the real implementation, not import the core chunk's stub.
pub fn smart_externals() -> Vec<String> {
    SDK_EXTERNALS
        .iter()
        .map(|s| s.to_string())
        .chain(["~sdk/all-composites".to_string()])
        .collect()
}

pub fn write_generated(project: &Project, dir: &Path, include_script_modules: bool) -> Result<()> {
    let slot = dir.join("composite-slot.js");
    std::fs::write(&slot, "export const compositeFromLoader = {}\n")
        .with_context(|| format!("writing {}", slot.display()))?;
    let entry = dir.join("sdk-runtime-entry.js");
    std::fs::write(
        &entry,
        registry_module(&registry_keys(project, include_script_modules)),
    )
    .with_context(|| format!("writing {}", entry.display()))?;
    Ok(())
}

/// The entry module of a runtime chunk: a registry object of lazily-`require`d
/// namespaces.
///
/// The getters must stay lazy — `@dcl/sdk/platform` calls
/// `getExplorerInformation({})` at module scope, so an eager object literal
/// evaluates a host call the moment the chunk is eval'd, before the scene has
/// started. `configurable: true` is what lets the loader overlay one registry
/// on another (`Object.defineProperty` refuses to redefine a non-configurable
/// property), which is how the smart chunk shadows `~sdk/script-utils`.
pub fn registry_module(keys: &[&str]) -> String {
    let defs = keys
        .iter()
        .map(|k| format!("  '{k}': __dclOneMemo(function () {{ return require('{k}') }})"))
        .collect::<Vec<_>>()
        .join(",\n");
    format!(
        r#"'use strict'
function __dclOneMemo(load) {{
  var value
  var done = false
  return function () {{
    if (!done) {{
      value = load()
      done = true
    }}
    return value
  }}
}}
var __dclOneDefs = {{
{defs}
}}
var __dclOneRegistry = {{}}
Object.keys(__dclOneDefs).forEach(function (key) {{
  Object.defineProperty(__dclOneRegistry, key, {{ enumerable: true, configurable: true, get: __dclOneDefs[key] }})
}})
module.exports = __dclOneRegistry
"#
    )
}

pub fn loader_stub(
    sdk_chunk_rel: &str,
    smart_chunk_rel: Option<&str>,
    scene_chunk_rel: &str,
    max_composite_entity: u32,
    mp: bool,
) -> String {
    LOADER_TEMPLATE
        .replace("__DCL_SCENE_CLI_CHUNK__", sdk_chunk_rel)
        .replace("__DCL_ONE_SMART_CHUNK__", smart_chunk_rel.unwrap_or(""))
        .replace("__DCL_ONE_SCENE_CHUNK__", scene_chunk_rel)
        .replace(
            "__DCL_ONE_MAX_COMPOSITE_ENTITY__",
            &max_composite_entity.to_string(),
        )
        .replace("__DCL_ONE_MP__", if mp { "true" } else { "false" })
}

pub fn write_loader_stub(outfile: &Path, stub: &str) -> Result<()> {
    if let Some(dir) = outfile.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(outfile, stub).map_err(|e| {
        crate::ux::UserError::new(
            format!(
                "cannot write the split loader stub to {}",
                outfile.display()
            ),
            crate::ux::TrySteps::one("check write permission on the project directory")
                .and("check \"main\" in scene.json points at a writable file path"),
        )
        .caused_by(e)
        .into()
    })
}

fn beside(main: &str, name: &str) -> String {
    match main.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{name}"),
        None => name.to_string(),
    }
}

pub fn chunk_rel_paths(main: &str) -> (String, String) {
    (beside(main, "sdk-runtime.js"), beside(main, "scene.js"))
}

pub fn smart_chunk_rel_path(main: &str) -> String {
    beside(main, "sdk-smart-items.js")
}

/// The three chunk paths, scene-relative, next to `main`.
pub struct ChunkPaths {
    pub sdk: String,
    pub scene: String,
    pub smart: String,
}

impl ChunkPaths {
    pub fn of(main: &str) -> Self {
        let (sdk, scene) = chunk_rel_paths(main);
        ChunkPaths {
            sdk,
            scene,
            smart: smart_chunk_rel_path(main),
        }
    }
}

/// Everything the loader stub at `outfile` names; `write` re-emits it after a
/// field moves.
pub struct Loader {
    pub outfile: PathBuf,
    pub paths: ChunkPaths,
    pub smart_installed: bool,
    pub max_composite_entity: u32,
    pub mp: bool,
    /// A production build: written through [`compact_loader`].
    pub compact: bool,
}

impl Loader {
    pub fn render(&self) -> String {
        let stub = loader_stub(
            &self.paths.sdk,
            self.smart_installed.then_some(self.paths.smart.as_str()),
            &self.paths.scene,
            self.max_composite_entity,
            self.mp,
        );
        match self.compact {
            true => compact_loader(&stub),
            false => stub,
        }
    }

    pub fn write(&self) -> Result<()> {
        write_loader_stub(&self.outfile, &self.render())?;
        tracing::info!("loader stub saved {}", self.outfile.display());
        Ok(())
    }
}

pub fn write_marker(generated_dir: &Path) -> Result<()> {
    let p = generated_dir.join(MARKER_FILE);
    std::fs::write(&p, "1\n").with_context(|| format!("writing {}", p.display()))
}

pub fn clear_marker(generated_dir: &Path) {
    let _ = std::fs::remove_file(generated_dir.join(MARKER_FILE));
}

pub fn detect_split_build(root: &Path, main: &str) -> bool {
    if root.join(".dcl-one").join(MARKER_FILE).exists() {
        return true;
    }
    std::fs::read_to_string(root.join(main))
        .map(|s| s.contains(LOADER_MARKER))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loader_stub_substitutes_chunk_paths() {
        let s = loader_stub("bin/sdk-runtime.js", None, "bin/scene.js", 517, false);
        assert!(s.contains("'bin/sdk-runtime.js'"));
        assert!(s.contains("'bin/scene.js'"));
        assert!(s.contains("globalThis.DCL_MAX_COMPOSITE_ENTITY = 517"));
        assert!(!s.contains("__DCL_SCENE_CLI_CHUNK__"));
        assert!(!s.contains("__DCL_ONE_SMART_CHUNK__"));
        assert!(!s.contains("__DCL_ONE_SCENE_CHUNK__"));
        assert!(s.contains("var __dclOneMp = false"));
        assert!(
            loader_stub("a.js", None, "b.js", 0, true).contains("var __dclOneMp = true"),
            "the mp flag arms the comms wrap"
        );
        assert!(!s.contains("__DCL_ONE_MAX_COMPOSITE_ENTITY__"));
    }

    #[test]
    fn the_compact_loader_drops_only_comments_blank_lines_and_indentation() {
        let stub = loader_stub(
            "bin/sdk-runtime.js",
            Some("bin/sdk-smart-items.js"),
            "bin/scene.js",
            517,
            true,
        );
        let compact = compact_loader(&stub);
        assert!(compact.len() * 10 < stub.len() * 7, "it is worth doing");
        let code: Vec<&str> = stub
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("//"))
            .collect();
        assert_eq!(compact.lines().collect::<Vec<_>>(), code);
        assert!(compact.contains(LOADER_MARKER));
        assert!(compact.contains("var __dclOneMp = true"));
        assert!(compact.contains("//# sourceURL=dcl-one:///"));
        assert!(
            !stub.contains('`') || !code.iter().any(|line| line.contains('`')),
            "a template literal could span lines, and trimming would change it"
        );
        assert!(
            !code.iter().any(|line| line.contains("/*")),
            "a block comment could span lines"
        );
    }

    #[test]
    fn loader_stub_without_a_smart_chunk_leaves_the_path_empty() {
        let plain = loader_stub("bin/sdk-runtime.js", None, "bin/scene.js", 0, false);
        assert!(plain.contains("__dclOneSmartChunkPath = ''"));
        let smart = loader_stub(
            "bin/sdk-runtime.js",
            Some("bin/sdk-smart-items.js"),
            "bin/scene.js",
            0,
            false,
        );
        assert!(smart.contains("__dclOneSmartChunkPath = 'bin/sdk-smart-items.js'"));
    }

    /// Every entry of the SDK in this tree is a key: an entry that is an
    /// external of the scene and not in the registry builds, and throws when
    /// the scene loads.
    #[test]
    fn every_entry_of_the_sdk_in_the_tree_is_a_registry_key() {
        let entries = concat!(
            env!("DCL_ONE_ROOT"),
            "/library/js-sdk-toolchain/packages/@dcl/sdk/src"
        );
        let mut seen = 0;
        for entry in std::fs::read_dir(entries).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            let name = name.trim_end_matches(".ts");
            // `index` is `@dcl/sdk` itself; `internal` is no entry, and one
            // module of it is a key by its own path.
            let key = match name {
                "index" => "@dcl/sdk".to_string(),
                "internal" => "@dcl/sdk/internal/Observable".to_string(),
                name => format!("@dcl/sdk/{name}"),
            };
            assert!(is_registry_key(&key), "{key} is not a registry key");
            seen += 1;
        }
        assert!(seen > 10, "{seen} entries under {entries}");
    }

    #[test]
    fn older_sdks_do_not_require_auth_server_modules() {
        let dir = crate::scene::Tmp::new("split-auth-modules");
        let project = Project {
            root: dir.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let old = core_registry_keys(&project);
        assert!(old.contains(&"@dcl/sdk"));
        assert!(!old.contains(&"@dcl/sdk/network/events"));
        assert!(!old.contains(&"@dcl/sdk/server"));
        assert!(!old.contains(&"@dcl/sdk/cast"));
        let sdk = dir.0.join("node_modules/@dcl/sdk");
        std::fs::create_dir_all(sdk.join("network/events")).unwrap();
        std::fs::write(
            sdk.join("network/events/index.js"),
            "export const getRoom = () => null;",
        )
        .unwrap();
        std::fs::write(sdk.join("server.js"), "export const Storage = {};").unwrap();
        std::fs::create_dir_all(sdk.join("cast")).unwrap();
        std::fs::write(
            sdk.join("cast/index.js"),
            "export const openCast = () => null;",
        )
        .unwrap();
        let current = core_registry_keys(&project);
        assert!(current.contains(&"@dcl/sdk/network/events"));
        assert!(current.contains(&"@dcl/sdk/server"));
        assert!(current.contains(&"@dcl/sdk/cast"));
    }

    /// The entry of the SDK chunk requires only modules the installed
    /// `@dcl/sdk` has: one that asked for `@dcl/sdk/players` of an SDK
    /// without it would stop the bundler.
    #[test]
    fn a_key_the_installed_sdk_does_not_have_is_left_out() {
        let dir = crate::scene::Tmp::new("split-old-sdk");
        let project = Project {
            root: dir.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let everything = core_registry_keys(&project);
        for key in [
            "@dcl/sdk/players",
            "@dcl/sdk/platform",
            "@dcl/sdk/text-codec",
        ] {
            assert!(everything.contains(&key), "no SDK sources: {key} stays");
        }
        for file in [
            "index.js",
            "ecs.js",
            "math.js",
            "react-ecs.js",
            "message-bus.js",
        ] {
            dir.write(
                &format!("node_modules/@dcl/sdk/{file}"),
                "module.exports = {}\n",
            );
        }
        dir.write(
            "node_modules/@dcl/sdk/testing/index.js",
            "module.exports = {}\n",
        );
        let old = core_registry_keys(&project);
        for key in [
            "@dcl/sdk",
            "@dcl/sdk/ecs",
            "@dcl/sdk/math",
            "@dcl/sdk/testing",
        ] {
            assert!(old.contains(&key), "{key} is in this SDK: {old:?}");
        }
        for key in [
            "@dcl/sdk/players",
            "@dcl/sdk/network",
            "@dcl/sdk/network/message-bus-sync",
            "@dcl/sdk/platform",
            "@dcl/sdk/text-codec",
            "@dcl/sdk/server",
        ] {
            assert!(!old.contains(&key), "{key} is not in this SDK: {old:?}");
        }
        for key in ["@dcl/ecs", "@dcl/ecs-math", "react", "~sdk/script-utils"] {
            assert!(
                old.contains(&key),
                "{key} is not a module of @dcl/sdk: {old:?}"
            );
        }
        let entry = registry_module(&old);
        assert!(!entry.contains("@dcl/sdk/players"), "{entry}");
    }

    /// One answer decides the chunk's keys, the scene's externals and the
    /// script runtime: what the installed asset-packs imports of the SDK,
    /// against what the installed SDK has.
    #[test]
    fn asset_packs_is_bundled_when_the_sdk_has_what_it_imports() {
        let dir = crate::scene::Tmp::new("split-packs-needs");
        let project = Project {
            root: dir.0.clone(),
            scene_json: serde_json::json!({}),
        };
        assert_eq!(asset_packs(&project), AssetPacks::Absent);
        assert!(!scene_externals(&project).contains(&"@dcl/asset-packs".to_string()));
        for file in ["index.js", "ecs.js", "math.js"] {
            dir.write(
                &format!("node_modules/@dcl/sdk/{file}"),
                "module.exports = {}\n",
            );
        }
        let packs = "node_modules/@dcl/asset-packs";
        dir.write(
            &format!("{packs}/package.json"),
            "{\"version\":\"2.15.2\"}\n",
        );
        // 2.15 imports what a 7.23 SDK has.
        dir.write(
            &format!("{packs}/dist/scene-entrypoint.js"),
            "import { engine } from '@dcl/sdk/ecs';\nimport {Vector3} from \"@dcl/sdk/math\"\n// see '@dcl/sdk/text-codec'\n",
        );
        let bundled = AssetPacks::Bundled(dir.0.join(packs));
        assert_eq!(asset_packs(&project), bundled);
        let keys = registry_keys(&project, false);
        assert!(keys.contains(&"@dcl/asset-packs"), "{keys:?}");
        assert!(keys.contains(&"@dcl/asset-packs/dist/scene-entrypoint"));
        assert!(scene_externals(&project).contains(&"@dcl/asset-packs".to_string()));

        // 2.17 imports two modules that SDK lacks: the chunk is built without
        // it, and it stays an external of the scene, never a second copy.
        dir.write(
            &format!("{packs}/package.json"),
            "{\"version\":\"2.17.0\"}\n",
        );
        dir.write(
            &format!("{packs}/dist/admin-toolkit-ui/index.js"),
            "const p = require('@dcl/sdk/platform');\nimport('@dcl/sdk/text-codec.js')\n",
        );
        let touch = std::fs::File::options()
            .write(true)
            .open(dir.0.join(packs).join("package.json"))
            .unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        touch.set_modified(later).unwrap();
        let lacks = AssetPacks::Lacks(vec![
            "@dcl/sdk/platform".to_string(),
            "@dcl/sdk/text-codec".to_string(),
        ]);
        assert_eq!(asset_packs(&project), lacks);
        assert!(!registry_keys(&project, false).contains(&"@dcl/asset-packs"));
        assert!(!registry_keys(&project, true).contains(&"@dcl/asset-packs"));
        assert!(scene_externals(&project).contains(&"@dcl/asset-packs".to_string()));
        let AssetPacks::Lacks(missing) = asset_packs(&project) else {
            unreachable!()
        };
        let stop = format!("{:?}", asset_packs_needs(&project, &missing));
        assert!(stop.contains("@dcl/asset-packs 2.17.0"), "{stop}");
        assert!(
            stop.contains("@dcl/sdk/platform, @dcl/sdk/text-codec"),
            "{stop}"
        );

        for file in ["platform.js", "text-codec.js"] {
            dir.write(
                &format!("node_modules/@dcl/sdk/{file}"),
                "module.exports = {}\n",
            );
        }
        assert_eq!(asset_packs(&project), bundled);
        assert!(registry_keys(&project, false).contains(&"@dcl/asset-packs"));
    }

    #[test]
    fn an_older_asset_packs_publishes_only_the_modules_it_has() {
        let dir = crate::scene::Tmp::new("split-packs-modules");
        for module in ["events.js", "admin-toolkit-ui/index.js"] {
            dir.write(&format!("node_modules/@dcl/asset-packs/dist/{module}"), "");
        }
        let project = Project {
            root: dir.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let mut with_scripts = registry_keys(&project, true);
        with_scripts.retain(|key| key.contains("asset-packs"));
        assert_eq!(
            with_scripts,
            [
                "@dcl/asset-packs",
                "@dcl/asset-packs/dist/admin-toolkit-ui",
                "@dcl/asset-packs/dist/events"
            ]
        );

        let mut without_scripts = registry_keys(&project, false);
        without_scripts.retain(|key| key.contains("asset-packs"));
        assert_eq!(
            without_scripts,
            ["@dcl/asset-packs", "@dcl/asset-packs/dist/scene-entrypoint"],
            "scriptless npm-flow scenes must not pull extra asset-packs script modules"
        );
    }

    /// A module that a catalogue script imports and the smart chunk does not
    /// publish stops the scene when it loads.
    #[test]
    fn the_catalogue_scripts_import_only_published_modules() {
        let packs = concat!(
            env!("DCL_ONE_ROOT"),
            "/apps/creator-hub/packages/asset-packs/packs"
        );
        let mut imports = 0;
        for entry in ignore::WalkBuilder::new(packs).build().flatten() {
            let path = entry.path();
            if !path.extension().is_some_and(|e| e == "ts" || e == "tsx") {
                continue;
            }
            let code = std::fs::read_to_string(path).unwrap();
            let modules =
                [("from '", '\''), ("from \"", '"')]
                    .into_iter()
                    .flat_map(|(delim, quote)| {
                        code.split(delim)
                            .skip(1)
                            .filter_map(move |rest| rest.split(quote).next())
                    });
            for module in modules.filter(|module| module.starts_with("@dcl/asset-packs")) {
                imports += 1;
                assert!(
                    SMART_REGISTRY_KEYS.contains(&module),
                    "{}: {module} is not a smart registry key",
                    path.display()
                );
            }
        }
        assert!(imports > 0, "no script under {packs}");
    }

    #[test]
    fn registry_keys_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for k in REGISTRY_KEYS {
            assert!(seen.insert(*k), "duplicate registry key {k}");
        }
        let core: std::collections::HashSet<_> = REGISTRY_KEYS.iter().collect();
        let mut seen_smart = std::collections::HashSet::new();
        for k in SMART_REGISTRY_KEYS {
            assert!(seen_smart.insert(*k), "duplicate smart registry key {k}");
            if core.contains(k) {
                assert_eq!(*k, "~sdk/script-utils", "unexpected shadowed key {k}");
            }
        }
    }

    #[test]
    fn registry_module_getters_are_lazy_and_configurable() {
        let m = registry_module(&["@dcl/sdk/platform"]);
        assert!(m.contains("__dclOneMemo(function () { return require('@dcl/sdk/platform') })"));
        assert!(m.contains("configurable: true"));
    }

    #[test]
    fn smart_externals_do_not_cover_script_utils() {
        let e = smart_externals();
        assert!(e.iter().any(|s| s == "@dcl/sdk/*"));
        assert!(e.iter().any(|s| s == "~sdk/all-composites"));
        assert!(!e.iter().any(|s| s == "~sdk/script-utils"));
    }

    #[test]
    fn detect_split_build_via_loader_marker_or_marker_file() {
        let t = crate::scene::Tmp::new("split-detect");
        let root = &t.0;
        assert!(!detect_split_build(root, "bin/index.js"));
        t.write(
            "bin/index.js",
            "'use strict'\nmodule.exports.onStart = async function () {}\n",
        );
        assert!(!detect_split_build(root, "bin/index.js"));
        t.write(
            "bin/index.js",
            loader_stub("bin/sdk-runtime.js", None, "bin/scene.js", 0, false),
        );
        assert!(detect_split_build(root, "bin/index.js"));
        std::fs::remove_file(root.join("bin/index.js")).unwrap();
        std::fs::create_dir_all(root.join(".dcl-one")).unwrap();
        write_marker(&root.join(".dcl-one")).unwrap();
        assert!(detect_split_build(root, "bin/index.js"));
        clear_marker(&root.join(".dcl-one"));
        assert!(!detect_split_build(root, "bin/index.js"));
    }

    #[test]
    fn chunk_paths_derive_from_main() {
        assert_eq!(
            chunk_rel_paths("bin/index.js"),
            ("bin/sdk-runtime.js".to_string(), "bin/scene.js".to_string())
        );
        assert_eq!(
            chunk_rel_paths("index.js"),
            ("sdk-runtime.js".to_string(), "scene.js".to_string())
        );
        assert_eq!(
            smart_chunk_rel_path("bin/index.js"),
            "bin/sdk-smart-items.js"
        );
        assert_eq!(smart_chunk_rel_path("index.js"), "sdk-smart-items.js");
    }
}
