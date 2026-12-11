#![allow(clippy::unwrap_used, reason = "test support")]

//! The cases `@dcl/sdk-commands` and this CLI share: a scene's tsconfig.json
//! before the build, the file and the edits each tool has to give, and the
//! compiler options each has to hand the compiler.
//! `library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/README.md`
//! states the format. A case is a folder, so a new one is run here with no
//! change to this file.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use dcl_scene_cli::tsconfig::{effective, effective_file, prepare_with};

/// The file the CLI writes the effective configuration to, from the
/// scene's folder.
const EFFECTIVE: &str = ".dcl-cache/tsconfig.json";

/// Outside the crate: the folder is the one sdk-commands' own test reads.
const FIXTURES: &str = concat!(
    env!("DCL_ONE_ROOT"),
    "/library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7"
);

/// Every file below `dir`, by its path from there with `/`.
fn files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(top: &Path, dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(top, &path, out);
                continue;
            }
            let rel = path.strip_prefix(top).unwrap().to_string_lossy();
            out.insert(rel.replace('\\', "/"), std::fs::read(&path).unwrap());
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

fn copy(from: &Path, to: &Path) {
    for (rel, bytes) in files(from) {
        let path = to.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }
}

/// What the embedded TypeScript says of the scene in `dir` when it is given
/// `config`: nothing when it accepts it. None in a build that embeds no
/// compiler for its platform.
fn report(dir: &Path, config: &Path) -> Option<String> {
    dcl_scene_cli::init::TYPESCRIPT_PLATFORM_PACKAGE?;
    let tsc = dcl_scene_cli::typescript::locate().unwrap();
    let ran = std::process::Command::new(tsc)
        .arg("-p")
        .arg(config.strip_prefix(dir).unwrap())
        .args(["--noEmit", "--pretty", "false"])
        .current_dir(dir)
        .output()
        .unwrap();
    let said = [ran.stdout, ran.stderr].concat();
    let said = String::from_utf8_lossy(&said).trim().to_string();
    Some(match (ran.status.success(), said.is_empty()) {
        (true, _) => said,
        (false, false) => said,
        (false, true) => format!("{}", ran.status),
    })
}

/// A value of the effective configuration with each path written from the
/// scene's folder, as `check` has it; a path that starts at a root is
/// without the drive Windows puts in front of it.
fn from_scene(value: &serde_json::Value, root: &str) -> serde_json::Value {
    use serde_json::Value;
    let drive = |text: &str| {
        let bytes = text.as_bytes();
        bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":/"
    };
    match value {
        Value::String(text) if text == root => Value::String(".".into()),
        Value::String(text) => match text.strip_prefix(root).and_then(|at| at.strip_prefix('/')) {
            Some(below) => Value::String(format!("./{below}")),
            None if drive(text) => Value::String(text[2..].into()),
            None => value.clone(),
        },
        Value::Array(all) => Value::Array(all.iter().map(|at| from_scene(at, root)).collect()),
        Value::Object(all) => {
            let member = |(key, at): (&String, &Value)| (key.clone(), from_scene(at, root));
            Value::Object(all.iter().map(member).collect())
        }
        other => other.clone(),
    }
}

/// What one case gets wrong, one line each; empty when it is as expected.
fn differences(case: &Path) -> Vec<String> {
    let mut wrong = Vec::new();
    let expected: serde_json::Value =
        serde_json::from_slice(&std::fs::read(case.join("expected.json")).unwrap()).unwrap();
    let changed = expected["changed"].as_bool().unwrap();
    // `"check": null`: a chain the tools do not read to its end. They write
    // no configuration, and the compiler reads the scene's file as it is.
    let unread = expected["check"].is_null();
    let same_as_file = unread || expected["check"]["sameAsFile"].as_bool().unwrap();
    let expected_file = std::fs::read(case.join("expected/tsconfig.json")).unwrap();
    let scene = tempfile::tempdir().unwrap();
    // The folder as the CLI has it: a scene's root is a resolved path.
    let root = scene.path().canonicalize().unwrap();
    copy(&case.join("input"), &root);
    let before = files(&root);
    let own = root.join("tsconfig.json");
    // TypeScript 7 rejects the input of every case but the clean one.
    let clean = !changed && same_as_file && !unread;
    if report(&root, &own).is_some_and(|said| said.is_empty() != clean) {
        wrong.push("TypeScript does not reject the input, or rejects the clean one".into());
    }
    wrong.extend(left_without_the_edit(&root, &expected["check"]));

    let first = prepare_with(&root, true);
    let after = files(&root);
    if after["tsconfig.json"] != expected_file {
        wrong.push(format!(
            "tsconfig.json is\n{}\nexpected\n{}",
            String::from_utf8_lossy(&after["tsconfig.json"]).escape_debug(),
            String::from_utf8_lossy(&expected_file).escape_debug()
        ));
    }
    let edits = serde_json::to_value(&first.edits).unwrap();
    if edits != expected["edits"] {
        wrong.push(format!("edits are {edits}, expected {}", expected["edits"]));
    }
    if first.not_written.is_some() {
        wrong.push(format!("not written: {:?}", first.not_written));
    }
    if (after["tsconfig.json"] != before["tsconfig.json"]) != changed {
        wrong.push(format!("changed is not {changed}"));
    }
    // One line for a file that changed, the text sdk-commands says too, and
    // nothing for a file that was left.
    let said = || dcl_scene_cli::tsconfig::updated_line(&first.edits);
    let line = (!first.edits.is_empty()).then(said);
    let line = line.map_or(serde_json::Value::Null, serde_json::Value::String);
    if line != expected["line"] {
        wrong.push(format!("the line is {line}, expected {}", expected["line"]));
    }
    // No other file of the scene changes: what the CLI writes for itself is
    // in its own cache folder.
    let others = |all: &BTreeMap<String, Vec<u8>>| {
        let own = ["tsconfig.json", ".dcl-cache/.gitignore", EFFECTIVE];
        let mut all = all.clone();
        all.retain(|name, _| !own.contains(&name.as_str()));
        all
    };
    if others(&after) != others(&before) {
        let names: Vec<_> = after.keys().collect();
        wrong.push(format!("another file changed or was left: {names:?}"));
    }

    // What the compiler gets: the options of `check`, in the scene's own
    // file when it says the same, in the effective configuration when not.
    match effective(&root) {
        None if unread => {}
        None => wrong.push("the chain does not read".into()),
        Some(_) if unread => wrong.push("a configuration for a chain that is not read".into()),
        Some(effective) => {
            if effective.neutral == same_as_file {
                wrong.push(format!("sameAsFile is not {same_as_file}"));
            }
            let options = from_scene(
                &effective.config["compilerOptions"],
                own.parent().unwrap().to_str().unwrap(),
            );
            if options != expected["check"]["compilerOptions"] {
                wrong.push(format!(
                    "the compiler gets {options}, expected {}",
                    expected["check"]["compilerOptions"]
                ));
            }
            if !same_as_file {
                let text = after.get(EFFECTIVE).cloned().unwrap_or_default();
                let mut written: serde_json::Value =
                    serde_json::from_slice(&text).unwrap_or_default();
                if let Some(members) = written.as_object_mut() {
                    members.remove("//");
                }
                if written != effective.config {
                    wrong.push(format!("{EFFECTIVE} is {written}"));
                }
            }
        }
    }
    let given = match same_as_file {
        true => own.clone(),
        false => effective_file(&root),
    };
    if first.config != given {
        wrong.push(format!("the compiler is given {}", first.config.display()));
    }
    if after.contains_key(EFFECTIVE) == same_as_file {
        wrong.push(format!(
            "{EFFECTIVE} is written when it is not due, or is not when due"
        ));
    }
    wrong.extend(compiler_differences(&root, &first.config, unread));

    let second = prepare_with(&root, true);
    if !second.edits.is_empty() || second.config != first.config || files(&root) != after {
        wrong.push("a second run edits again".into());
    }
    wrong
}

/// What the compiler gets wrong when it is given `config`: it accepts the
/// sources of a case, and rejects a chain the tools do not read (`unread`)
/// in a report that names the creator's file.
fn compiler_differences(root: &Path, config: &Path, unread: bool) -> Vec<String> {
    let Some(said) = report(root, config) else {
        return Vec::new();
    };
    match (unread, said.is_empty()) {
        (false, false) => vec![format!(
            "TypeScript rejects what the build gives it: {said}"
        )],
        (true, true) => vec!["TypeScript accepts a chain the tools do not read".into()],
        (true, false) if !said.contains("tsconfig.json") || said.contains(EFFECTIVE) => {
            vec![format!("the report does not name the scene's file: {said}")]
        }
        _ => Vec::new(),
    }
}

/// `--no-tsconfig-edit`, on a copy of the scene in `root`: what it gets
/// wrong. No file of the scene changes and nothing is to be said, on a first
/// run and on a second; the compiler gets the configuration of the file as
/// it is, with the options of `check`, and ends as it does on the edited
/// file.
fn left_without_the_edit(root: &Path, check: &serde_json::Value) -> Vec<String> {
    let unread = check.is_null();
    let mut wrong = Vec::new();
    let scene = tempfile::tempdir().unwrap();
    let copy = scene.path().canonicalize().unwrap();
    self::copy(root, &copy);
    let before = files(&copy);
    for run in ["first", "second"] {
        let prepared = prepare_with(&copy, false);
        if !prepared.edits.is_empty() || prepared.not_written.is_some() {
            wrong.push(format!(
                "without the edit, the {run} run has something to say"
            ));
        }
        let mut after = files(&copy);
        let own = [".dcl-cache/.gitignore", EFFECTIVE];
        after.retain(|name, _| !own.contains(&name.as_str()));
        if after != before {
            wrong.push(format!("without the edit, the {run} run changes a file"));
        }
        if unread && prepared.config != copy.join("tsconfig.json") {
            wrong.push("without the edit, a configuration for a chain that is not read".into());
        }
        if prepared.config == effective_file(&copy) {
            let text = std::fs::read(&prepared.config).unwrap_or_default();
            let written: serde_json::Value = serde_json::from_slice(&text).unwrap_or_default();
            let options = from_scene(&written["compilerOptions"], copy.to_str().unwrap());
            if options != check["compilerOptions"] {
                wrong.push(format!(
                    "without the edit, the compiler gets {options}, expected {}",
                    check["compilerOptions"]
                ));
            }
        }
        let said = compiler_differences(&copy, &prepared.config, unread);
        wrong.extend(
            said.into_iter()
                .map(|said| format!("without the edit, {said}")),
        );
    }
    wrong
}

#[test]
fn every_shared_case_gives_the_file_the_edits_and_the_compiler_options_sdk_commands_gives() {
    let mut cases: Vec<PathBuf> = std::fs::read_dir(FIXTURES)
        .unwrap_or_else(|e| panic!("the shared fixtures are not at {FIXTURES}: {e}"))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.join("expected.json").is_file())
        .collect();
    cases.sort();
    assert!(cases.len() >= 38, "{} cases in {FIXTURES}", cases.len());
    let wrong: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let wrong = differences(case);
            let name = case.file_name().unwrap().to_string_lossy();
            (!wrong.is_empty()).then(|| format!("{name}:\n  {}", wrong.join("\n  ")))
        })
        .collect();
    assert!(
        wrong.is_empty(),
        "{} of {} cases differ from {FIXTURES}:\n{}",
        wrong.len(),
        cases.len(),
        wrong.join("\n")
    );
}

/// One entry of `extends.json`: an `extends` value, the files around it and
/// the file it names.
#[derive(serde::Deserialize)]
struct Extends {
    name: String,
    extends: String,
    from: Option<String>,
    files: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    links: BTreeMap<String, String>,
    resolves: Option<String>,
    compiler: Option<String>,
}

/// What one entry gets wrong; empty when it is as expected.
fn extends_differences(each: &Extends) -> Vec<String> {
    let mut wrong = Vec::new();
    let scene = tempfile::tempdir().unwrap();
    let root = scene.path().canonicalize().unwrap();
    let write = |rel: &str, text: String| {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    for (file, content) in &each.files {
        // A tsconfig file of the table says which one it is, in a setting
        // the compiler shows.
        let text = match content {
            serde_json::Value::Null => {
                serde_json::json!({ "compilerOptions": { "types": [file] } }).to_string()
            }
            serde_json::Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        write(file, text);
    }
    #[cfg(not(unix))]
    if !each.links.is_empty() {
        return Vec::new();
    }
    #[cfg(unix)]
    for (link, target) in &each.links {
        let link = root.join(link);
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(target, &link).unwrap();
    }
    let from = each.from.as_deref().unwrap_or("tsconfig.json");
    let own = serde_json::json!({ "extends": each.extends, "include": ["src"] });
    let from = write(from, own.to_string());
    let folder = from.parent().unwrap();
    std::fs::create_dir_all(folder.join("src")).unwrap();
    std::fs::write(folder.join("src/index.ts"), "export {}\n").unwrap();

    let mut reader = dcl_scene_cli::tsconfig_extends::Resolver::default();
    let found = reader.extended(&from, &each.extends);
    let found = found.map(|file| {
        let rel = file.strip_prefix(&root).unwrap_or(&file).to_string_lossy();
        rel.replace('\\', "/")
    });
    if found != each.resolves {
        wrong.push(format!("names {found:?}, expected {:?}", each.resolves));
    }
    // A file this reader does not name leaves the scene's own file to the
    // compiler.
    if found.is_none() && effective(folder).is_some() {
        wrong.push("an effective configuration without the file".into());
    }
    // TypeScript 7.0.2 reads that file.
    if dcl_scene_cli::init::TYPESCRIPT_PLATFORM_PACKAGE.is_some() {
        let tsc = dcl_scene_cli::typescript::locate().unwrap();
        let shown = std::process::Command::new(tsc)
            .args(["--showConfig", "-p"])
            .arg(&from)
            .current_dir(&root)
            .output()
            .unwrap();
        let shown: serde_json::Value = serde_json::from_slice(&shown.stdout).unwrap_or_default();
        let named = each.compiler.as_ref().or(each.resolves.as_ref());
        let named = named.map_or(serde_json::Value::Null, |file| serde_json::json!([file]));
        let types = &shown["compilerOptions"]["types"];
        if *types != named {
            wrong.push(format!("the compiler reads {types}, expected {named}"));
        }
    }
    wrong
}

#[test]
fn every_extends_value_of_the_shared_table_names_the_file_the_compiler_reads() {
    let table = Path::new(FIXTURES).join("extends.json");
    let table: Vec<Extends> = serde_json::from_slice(&std::fs::read(table).unwrap()).unwrap();
    assert!(table.len() >= 35, "{} entries", table.len());
    let wrong: Vec<String> = table
        .iter()
        .filter_map(|each| {
            let wrong = extends_differences(each);
            (!wrong.is_empty()).then(|| format!("{}:\n  {}", each.name, wrong.join("\n  ")))
        })
        .collect();
    assert!(
        wrong.is_empty(),
        "{} of {} entries differ:\n{}",
        wrong.len(),
        table.len(),
        wrong.join("\n")
    );
}
