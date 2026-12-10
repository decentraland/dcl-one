#![allow(clippy::unwrap_used, reason = "test support")]

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

mod common {
    pub mod child;
    // Only the unix-only provisioned-scene tests (t2, t6) read the gate.
    #[cfg(unix)]
    pub mod env;
    #[cfg(unix)]
    pub mod testgate;
    pub mod wait;
}
use common::child::{Tail, terminate, wait_bounded};

const BIN: &str = env!("CARGO_BIN_EXE_dcl-scene-cli");

/// Bounds every child this file spawns; `Command::output()` has no timeout of
/// its own. The product's waits are user-scale: `deploy` without a key hands
/// off to the browser linker and waits `DCL_SCENE_CLI_LINKER_TIMEOUT_SECS`,
/// default **600 seconds**, so one test that reaches that path by mistake turns
/// this file into a twelve-minute CI outage that still ends green.
const CHILD_TIMEOUT: Duration = Duration::from_secs(60);

const SCENE_OK: &str =
    r#"{"main":"bin/index.js","runtimeVersion":"7","scene":{"parcels":["0,0"],"base":"0,0"}}"#;
const SCENE_WORLD: &str = r#"{"main":"bin/index.js","runtimeVersion":"7","scene":{"parcels":["0,0"],"base":"0,0"},"worldConfiguration":{"name":"example.dcl.eth"}}"#;
const TSCONFIG: &str = r#"{"compilerOptions":{}}"#;
const WEARABLE_OK: &str = r#"{"id":"0f0e0d0c-0b0a-4900-8807-060504030201","name":"Test Glasses","description":"t","rarity":"mythic","data":{"replaces":[],"hides":[],"tags":[],"category":"eyewear","representations":[{"bodyShapes":["urn:decentraland:off-chain:base-avatars:BaseMale"],"mainFile":"model.glb","contents":["model.glb"],"overrideHides":[],"overrideReplaces":[]}]}}"#;

struct Fixture(PathBuf);

impl Fixture {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "dcl-scene-cli-errgate-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Fixture(dir)
    }

    fn write(&self, rel: &str, contents: &str) {
        self.write_bytes(rel, contents.as_bytes());
    }

    fn write_bytes(&self, rel: &str, contents: &[u8]) {
        let p = self.0.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, contents).unwrap();
    }

    fn mkdir(&self, rel: &str) {
        std::fs::create_dir_all(self.0.join(rel)).unwrap();
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn dir_arg(&self) -> String {
        self.0.display().to_string()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn cli(args: &[&str], envs: &[(&str, &str)]) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.args(args);
    for k in [
        "DCL_PRIVATE_KEY",
        "RUST_LOG",
        "NO_COLOR",
        "DCL_SCENE_CLI_TARGET_SERVER",
        "DCL_SCENE_CLI_LINKER_TIMEOUT_SECS",
    ] {
        cmd.env_remove(k);
    }
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

fn run(args: &[&str], envs: &[(&str, &str)]) -> Output {
    run_with_limit(args, envs, CHILD_TIMEOUT)
}

fn run_with_limit(args: &[&str], envs: &[(&str, &str)], limit: Duration) -> Output {
    let mut child = cli(args, envs).spawn().unwrap();
    let mut out = Tail::spawn(child.stdout.take().unwrap());
    let mut err = Tail::spawn(child.stderr.take().unwrap());
    let Some(status) = wait_bounded(&mut child, limit) else {
        let stderr = err.text();
        let stdout = out.text();
        terminate(&mut child);
        panic!(
            "`dcl-scene-cli {}` was still running after {limit:?} and was killed.\n\
             A CLI error path must not wait on a user: check for a fall-through to the \
             browser linker, whose default wait is {}s.\nstdout so far: {stdout}\n\
             stderr so far: {stderr}",
            args.join(" "),
            dcl_scene_cli::linker::DEFAULT_TIMEOUT_SECS,
        );
    };
    Output {
        status,
        stdout: out.finish(),
        stderr: err.finish(),
    }
}

fn stderr_of(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

/// The bound on [`run`], exercised on the one CLI path that really does wait on
/// a human: `deploy` with no key falls through to the browser linker and its
/// `DCL_SCENE_CLI_LINKER_TIMEOUT_SECS`, default 600.
#[test]
fn a_cli_run_that_waits_on_a_human_fails_the_test_instead_of_waiting_with_it() {
    let f = Fixture::new("bound");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target-content",
        "http://127.0.0.1:9",
        "--no-browser",
    ];
    let envs = [("DCL_SCENE_CLI_LINKER_TIMEOUT_SECS", "25")];

    let began = Instant::now();
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_with_limit(&args, &envs, Duration::from_secs(2))
    }));
    std::panic::set_hook(hook);
    let elapsed = began.elapsed();

    let panic = outcome.err().unwrap_or_else(|| {
        panic!(
            "run_with_limit waited out a child that hangs for 25s under a 2s bound \
             and returned normally after {elapsed:?}: the bound is not being applied"
        )
    });
    let message = panic
        .downcast_ref::<String>()
        .cloned()
        .unwrap_or_else(|| "<non-string panic>".to_string());
    assert!(
        elapsed < Duration::from_secs(20),
        "the bound fired only after {elapsed:?}"
    );
    assert!(
        message.contains("still running after"),
        "the failure must say the child was killed, not just fail: {message}"
    );
    assert!(
        message.contains("--target-content"),
        "the failure must name the argv that hung: {message}"
    );
    assert!(
        message.contains(&dcl_scene_cli::linker::DEFAULT_TIMEOUT_SECS.to_string()),
        "the failure must point at the product default that causes this: {message}"
    );
}

fn assert_contract(out: &Output, tmp: &Path, what_contains: &str) {
    let err = stderr_of(out);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        !out.status.success(),
        "expected failure, got {:?}\nstdout: {stdout}\nstderr: {err}",
        out.status
    );
    let error_lines: Vec<&str> = err.lines().filter(|l| l.starts_with("Error: ")).collect();
    assert_eq!(error_lines.len(), 1, "stderr: {err}");
    assert!(
        error_lines[0].contains(what_contains),
        "wanted {what_contains:?} in {:?}\nstderr: {err}",
        error_lines[0]
    );
    assert!(
        err.lines()
            .any(|l| l.trim_start().starts_with("\u{2192} try: ")),
        "no try line\nstderr: {err}"
    );
    assert!(!err.contains('\u{1b}'), "ANSI leaked\nstderr: {err}");
    assert!(!err.contains("os error"), "os error leaked\nstderr: {err}");
    assert!(!err.contains("Caused by"), "stderr: {err}");
    assert!(!err.contains("caused by:"), "stderr: {err}");
    let tmp_str = tmp.to_string_lossy();
    for line in err
        .lines()
        .filter(|l| l.trim_start().starts_with("\u{2192} try:"))
    {
        assert!(
            !line.contains(tmp_str.as_ref()),
            "try line leaks the fixture path: {line}"
        );
    }
}

fn assert_verbose_chain(args: &[&str], envs: &[(&str, &str)]) {
    let mut with_v: Vec<&str> = args.to_vec();
    with_v.push("--verbose");
    let out = run(&with_v, envs);
    assert!(!out.status.success());
    assert!(
        stderr_of(&out).contains("caused by:"),
        "stderr: {}",
        stderr_of(&out)
    );
}

#[test]
fn g1_not_a_scene() {
    let f = Fixture::new("g1");
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "not a Decentraland scene");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g2_malformed_scene_json() {
    let f = Fixture::new("g2");
    f.write("scene.json", "{oops");
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "scene.json is not valid JSON");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g3_sdk6_scene() {
    let f = Fixture::new("g3");
    f.write("scene.json", r#"{"main":"bin/index.js"}"#);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "targets SDK 6");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g4_missing_main() {
    let f = Fixture::new("g4");
    f.write("scene.json", r#"{"runtimeVersion":"7"}"#);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "scene.json is missing \"main\"");
    assert!(stderr_of(&out).contains("add \"main\": \"bin/index.js\""));
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g5_missing_tsconfig() {
    let f = Fixture::new("g5");
    f.write("scene.json", SCENE_OK);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "no tsconfig.json");
    assert!(stderr_of(&out).contains("tsconfig.ecs7.json"));
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g6_missing_node_modules() {
    let f = Fixture::new("g6");
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir, "--skip-install"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "@dcl/sdk is not installed");
    assert!(stderr_of(&out).contains("build again without --skip-install"));
    assert!(stderr_of(&out).contains("dcl-scene-cli init --node-modules-only"));
    assert_verbose_chain(&args, &[]);
    assert!(
        !f.path().join("node_modules").exists(),
        "--skip-install writes no node_modules"
    );

    // A build that restores node_modules does it without a line: the scene builds, and
    // where its SDK came from is not the creator's concern. --verbose says it.
    let out = run(&["build", "--dir", &dir], &[]);
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        stderr_of(&out)
    );
    assert!(!printed.contains("vendored SDK"), "{printed}");
    std::fs::remove_dir_all(f.path().join("node_modules")).unwrap();
    let out = run(&["build", "--dir", &dir, "--verbose"], &[]);
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("restored it from the vendored SDK"),
        "a verbose build that restores node_modules says so"
    );
    assert!(
        f.path()
            .join("node_modules/@dcl/sdk/package.json")
            .is_file()
    );

    // A package.json that asks for another @dcl/sdk: the build that restores
    // node_modules names both, without --verbose and under --json too (on
    // stderr there). The next build restores nothing and says nothing.
    f.write(
        "package.json",
        r#"{ "devDependencies": { "@dcl/sdk": "7.1.0" } }"#,
    );
    for flags in [&[][..], &["--json"][..]] {
        std::fs::remove_dir_all(f.path().join("node_modules")).unwrap();
        let out = run(&[&["build", "--dir", &dir][..], flags].concat(), &[]);
        let printed = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            stderr_of(&out)
        );
        let named: Vec<&str> = printed
            .lines()
            .filter(|line| line.contains("@dcl/sdk 7.1.0"))
            .collect();
        assert_eq!(named.len(), 1, "{flags:?}: {printed}");
        assert!(named[0].contains("vendored SDK"), "{}", named[0]);
    }
    let out = run(&["build", "--dir", &dir], &[]);
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        stderr_of(&out)
    );
    assert!(!printed.contains("@dcl/sdk 7.1.0"), "{printed}");

    // The compiler's own report gives the cause. On the vendored SDK, a
    // system module that this SDK version does not declare: the headline
    // names it, and the first step removes node_modules before the install,
    // which brings the SDK package.json asks for.
    let failed = |index: &str| -> (String, String) {
        f.write("src/index.ts", index);
        let out = run(&["build", "--dir", &dir], &[]);
        let err = stderr_of(&out);
        assert!(!out.status.success(), "{err}");
        let headline = err.lines().find(|line| line.starts_with("Error:"));
        let step = err.lines().find(|line| line.contains("try:"));
        (
            headline.unwrap_or_default().to_string(),
            step.unwrap_or_default().to_string(),
        )
    };
    let storage = "import * as storage from '~system/SceneStorage'\nexport function main() { console.log(storage) }\n";
    let (headline, step) = failed(storage);
    assert!(headline.contains("type check failed"), "{headline}");
    assert!(
        headline.contains("does not have ~system/SceneStorage"),
        "{headline}"
    );
    assert!(
        step.contains("remove node_modules, then run npm install, then build again"),
        "{step}"
    );
    assert!(
        step.contains("package.json asks for @dcl/sdk 7.1.0"),
        "{step}"
    );
    // A scaffold asks for the vendored version itself: an install of that
    // version has the same modules, so the step names no install command.
    let vendored = std::fs::read_to_string(f.path().join("node_modules/@dcl/sdk/package.json"));
    let vendored: serde_json::Value = serde_json::from_str(&vendored.unwrap()).unwrap();
    let vendored = vendored["version"].as_str().unwrap().to_string();
    f.write(
        "package.json",
        &format!(r#"{{ "devDependencies": {{ "@dcl/sdk": "{vendored}" }} }}"#),
    );
    let (headline, step) = failed(storage);
    assert!(headline.contains(&vendored), "{headline}");
    assert!(
        step.contains("install the @dcl/sdk build this scene was written for"),
        "{step}"
    );
    assert!(!step.contains("npm install"), "{step}");
    // A part of an install that the copy does not declare.
    let (headline, step) = failed(
        "import * as number from '@dcl/ecs/dist/components/component-number'\nexport function main() { console.log(number) }\n",
    );
    assert!(
        headline.contains(
            "the @dcl/sdk in node_modules does not have @dcl/ecs/dist/components/component-number"
        ),
        "{headline}"
    );
    assert!(
        step.contains("remove node_modules, then run npm install"),
        "{step}"
    );
    // A system module the copy declares, which this tsconfig.json does not
    // load: the cause is the file, and the step, followed, builds.
    let runtime = "import * as runtime from '~system/Runtime'\nexport function main() { console.log(runtime) }\n";
    let (headline, step) = failed(runtime);
    assert!(
        headline.contains("tsconfig.json does not load the types"),
        "{headline}"
    );
    assert!(headline.contains("~system/Runtime"), "{headline}");
    assert!(
        step.contains(r#"add "extends": "@dcl/sdk/types/tsconfig.ecs7.json" to tsconfig.json"#),
        "{step}"
    );
    f.write(
        "tsconfig.json",
        r#"{"extends":"@dcl/sdk/types/tsconfig.ecs7.json","compilerOptions":{}}"#,
    );
    let out = run(&["build", "--dir", &dir], &[]);
    assert!(out.status.success(), "{}", stderr_of(&out));

    // With the SDK's settings, which are strict, a package the copy holds as
    // JavaScript alone is an error (TS7016), and the copy is its cause.
    let (headline, step) =
        failed("import * as rpc from '@dcl/rpc'\nexport function main() { console.log(rpc) }\n");
    assert!(
        headline.contains("the @dcl/sdk in node_modules does not have the types of @dcl/rpc"),
        "{headline}"
    );
    assert!(
        step.contains("remove node_modules, then run npm install"),
        "{step}"
    );
}

/// A type re-exported by name builds, and the names the bundler exported as
/// undefined make one line: under `--verbose` for a build that type-checks,
/// in every mode for one that skips the check, where nothing else reports a
/// value that is missing.
#[test]
fn g6b_a_type_re_exported_by_name_builds_and_the_names_make_one_line() {
    let f = Fixture::new("g6b");
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    f.write(
        "src/shapes.ts",
        "export interface Shape { sides: number }\nexport interface Edge { length: number }\nexport const square = { sides: 4 }\n",
    );
    f.write(
        "src/lib.ts",
        "export { Shape, Edge, square } from './shapes'\n",
    );
    f.write(
        "src/index.ts",
        "import { square } from './lib'\nexport function main() { console.log(square.sides) }\n",
    );
    let dir = f.dir_arg();
    let printed =
        |out: &Output| format!("{}{}", String::from_utf8_lossy(&out.stdout), stderr_of(out));
    let naming = |text: &str, name: &str| -> Vec<String> {
        let lines = text.lines().filter(|line| line.contains(name));
        lines.map(str::to_string).collect()
    };

    let out = run(&["build", "--dir", &dir], &[]);
    let checked = printed(&out);
    assert!(out.status.success(), "{checked}");
    assert!(naming(&checked, "Shape").is_empty(), "{checked}");
    let out = run(&["build", "--dir", &dir, "--verbose"], &[]);
    let verbose = printed(&out);
    let named = naming(&verbose, "Shape");
    assert_eq!(named.len(), 1, "{verbose}");
    assert!(named[0].contains("Edge"), "{}", named[0]);

    let out = run(&["build", "--dir", &dir, "--skip-type-check"], &[]);
    let unchecked = printed(&out);
    assert!(out.status.success(), "{unchecked}");
    let named = naming(&unchecked, "Shape");
    assert_eq!(named.len(), 1, "{unchecked}");
    assert!(named[0].contains("Edge"), "{}", named[0]);
    assert!(named[0].contains("type check"), "{}", named[0]);
    for text in [&checked, &verbose, &unchecked] {
        assert!(
            !text.contains("shimmed") && !text.contains("SHIMMED_EXPORT"),
            "{text}"
        );
    }

    // A run with no narration prints the line too, on stderr: with no type
    // check nothing else names what was exported as undefined.
    let out = run(
        &["build", "--dir", &dir, "--skip-type-check", "--json"],
        &[],
    );
    assert!(out.status.success(), "{}", printed(&out));
    let named = naming(&stderr_of(&out), "Shape");
    assert_eq!(named.len(), 1, "{}", printed(&out));
    assert!(named[0].contains("src/shapes.ts"), "{}", named[0]);
    let document = String::from_utf8_lossy(&out.stdout);
    assert!(!document.contains("exported as undefined"), "{document}");
    let out = run(&["build", "--dir", &dir, "--json"], &[]);
    assert!(
        naming(&printed(&out), "Shape").is_empty(),
        "{}",
        printed(&out)
    );

    // A value its module does not export, which the type check is told not
    // to look at: the bundler stops the build on it, checked or not, and
    // writes nothing as undefined.
    f.write(
        "src/index.ts",
        "// @ts-ignore\nimport { square, circle } from './shapes'\nexport function main() { console.log(square.sides, circle) }\n",
    );
    for args in [
        vec!["build", "--dir", &dir],
        vec!["build", "--dir", &dir, "--skip-type-check"],
    ] {
        let out = run(&args, &[]);
        let stopped = printed(&out);
        assert!(!out.status.success(), "{stopped}");
        assert!(stopped.contains("[MISSING_EXPORT]"), "{stopped}");
        assert!(stopped.contains("\"circle\""), "{stopped}");
        assert!(!stopped.contains("exported as undefined"), "{stopped}");
    }
}

/// A scene on its own install: an `@dcl/sdk` with sources, without `players`,
/// `platform` or `text-codec`, and the packages the SDK chunk is built from.
/// `packs_imports` is what the installed `@dcl/asset-packs` imports of the SDK;
/// its `dist/events.js` holds one module-level value, marked `EVENTS_COPY`.
fn older_sdk_scene(f: &Fixture, packs_imports: &str, editor_scene: bool) {
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    f.write(
        "src/index.ts",
        "export function main() { console.log('scene main') }\n",
    );
    let module = |rel: &str, code: &str| f.write(&format!("node_modules/{rel}"), code);
    module(
        "@dcl/sdk/package.json",
        r#"{"name":"@dcl/sdk","version":"7.23.1"}"#,
    );
    for file in [
        "index.js",
        "ecs.js",
        "math.js",
        "react-ecs.js",
        "composite-provider.js",
        "observables.js",
        "message-bus.js",
        "internal/Observable.js",
    ] {
        module(&format!("@dcl/sdk/{file}"), "export const engine = {}\n");
    }
    for file in [
        "@dcl/ecs/index.js",
        "@dcl/ecs/dist/components/index.js",
        "@dcl/ecs/dist/components/component-number.js",
        "@dcl/ecs/dist/serialization/ByteBuffer.js",
        "@dcl/ecs/dist/systems/crdt/index.js",
        "@dcl/ecs-math/index.js",
        "@dcl/ecs-math/dist/Matrix.js",
        "@dcl/ecs-math/dist/Plane.js",
        "@dcl/react-ecs/index.js",
        "react/index.js",
    ] {
        module(file, "export const stub = 1\n");
    }
    module(
        "@dcl/asset-packs/package.json",
        r#"{"name":"@dcl/asset-packs","version":"2.15.2","main":"dist/definitions.js"}"#,
    );
    module(
        "@dcl/asset-packs/dist/events.js",
        "const actions = new Map([['EVENTS_COPY', 1]])\nexport function getActionEvents(entity) { return actions.get(entity) }\n",
    );
    module(
        "@dcl/asset-packs/dist/definitions.js",
        "export { getActionEvents } from './events'\n",
    );
    module(
        "@dcl/asset-packs/dist/scene-entrypoint.js",
        &format!(
            "{packs_imports}import {{ getActionEvents }} from './events'\nexport function initAssetPacks(engine) {{ return getActionEvents(engine) }}\n"
        ),
    );
    module(
        "@dcl/sdk-commands/dist/logic/runtime-script.js",
        "\"use strict\";\nObject.defineProperty(exports, \"__esModule\", { value: true });\nexports.runScripts = runScripts;\nconst asset_packs_1 = require(\"@dcl/asset-packs\");\nfunction getScriptInstance() { return null }\nfunction getScriptInstancesByPath() { return [] }\nfunction getAllScriptInstances() { return [] }\nfunction callScriptMethod() {}\nfunction runScripts(engine, scripts) { return (0, asset_packs_1.getActionEvents)(engine) }\n",
    );
    if editor_scene {
        f.write(
            "assets/scene/main.composite",
            r#"{"version":1,"components":[{"name":"asset-packs::Actions","data":{}}]}"#,
        );
    }
}

fn events_copies(f: &Fixture) -> usize {
    let chunks = ["bin/index.js", "bin/sdk-runtime.js", "bin/scene.js"];
    let copies = chunks.iter().map(|chunk| {
        let code = std::fs::read_to_string(f.path().join(chunk)).unwrap_or_default();
        code.matches("EVENTS_COPY").count()
    });
    copies.sum()
}

/// An editor scene on @dcl/sdk 7.23 with the asset-packs published beside it,
/// which imports nothing that SDK lacks: the SDK chunk is built from the
/// modules the SDK has, and the build holds one copy of asset-packs. The
/// script runtime of the SDK chunk and the scene's `initAssetPacks` meet in
/// the state of `dist/events.js`, so a second copy in the scene chunk would
/// leave a script's action callback with no listener.
#[test]
fn g6c_an_older_sdk_builds_with_one_copy_of_asset_packs() {
    let f = Fixture::new("g6c");
    older_sdk_scene(&f, "import { engine } from '@dcl/sdk/ecs'\n", true);
    let dir = f.dir_arg();
    let cache = f.path().join("cache").display().to_string();
    let envs = [("XDG_CACHE_HOME", cache.as_str())];
    // The composite is read for the entrypoint only: main.crdt is the
    // inspector's to write, and this tree has none.
    let args = [
        "build",
        "--dir",
        &dir,
        "--skip-type-check",
        "--ignoreComposite",
    ];
    let out = run(&args, &envs);
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        stderr_of(&out)
    );
    assert!(out.status.success(), "{text}");
    let sdk = std::fs::read_to_string(f.path().join("bin/sdk-runtime.js")).unwrap();
    assert!(!sdk.contains("@dcl/sdk/players"), "a key this SDK lacks");
    assert!(
        sdk.contains("EVENTS_COPY"),
        "asset-packs is in the SDK chunk"
    );
    let scene = std::fs::read_to_string(f.path().join("bin/scene.js")).unwrap();
    assert!(
        scene.contains("@dcl/asset-packs/dist/scene-entrypoint"),
        "{scene}"
    );
    assert_eq!(events_copies(&f), 1, "{text}");
}

/// A current asset-packs beside that SDK imports `@dcl/sdk/text-codec`, which
/// the SDK lacks. A scene that does not use asset-packs builds without it; one
/// that does is stopped with the module named, and no chunk asks the loader
/// for a module that is not there.
#[test]
fn g6d_asset_packs_that_needs_a_module_the_sdk_lacks() {
    let f = Fixture::new("g6d");
    let imports =
        "import { engine } from '@dcl/sdk/ecs'\nimport { encode } from '@dcl/sdk/text-codec'\n";
    older_sdk_scene(&f, imports, false);
    let dir = f.dir_arg();
    let cache = f.path().join("cache").display().to_string();
    let envs = [("XDG_CACHE_HOME", cache.as_str())];
    let printed =
        |out: &Output| format!("{}{}", String::from_utf8_lossy(&out.stdout), stderr_of(out));

    let out = run(&["build", "--dir", &dir, "--skip-type-check"], &envs);
    assert!(out.status.success(), "{}", printed(&out));
    assert_eq!(events_copies(&f), 0, "the scene does not use it");
    let saved = std::fs::read_to_string(f.path().join("bin/scene.js")).unwrap();

    for (what, index, composite) in [
        (
            "the scene imports it",
            "import { initAssetPacks } from '@dcl/asset-packs/dist/scene-entrypoint'\nexport function main() { initAssetPacks({}) }\n",
            false,
        ),
        (
            "an editor scene",
            "export function main() { console.log('scene main') }\n",
            true,
        ),
    ] {
        f.write("src/index.ts", index);
        if composite {
            f.write(
                "assets/scene/main.composite",
                r#"{"version":1,"components":[{"name":"asset-packs::Actions","data":{}}]}"#,
            );
        }
        let args = [
            "build",
            "--dir",
            &dir,
            "--skip-type-check",
            "--ignoreComposite",
        ];
        let out = run(&args, &envs);
        let stopped = printed(&out);
        assert!(!out.status.success(), "{what}: {stopped}");
        assert!(
            stopped.contains("@dcl/asset-packs 2.15.2"),
            "{what}: {stopped}"
        );
        assert!(stopped.contains("@dcl/sdk/text-codec"), "{what}: {stopped}");
        assert!(stopped.contains("@dcl/sdk 7.23.1"), "{what}: {stopped}");
        let scene = std::fs::read_to_string(f.path().join("bin/scene.js")).unwrap();
        assert_eq!(scene, saved, "{what}: the last scene chunk stays");
    }
}

#[test]
fn g7_main_is_a_directory() {
    let f = Fixture::new("g7");
    f.write("scene.json", r#"{"main":"bin","runtimeVersion":"7"}"#);
    f.mkdir("bin");
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "which is a directory");
    assert!(stderr_of(&out).contains("set \"main\": \"bin/index.js\""));
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g8_port_already_in_use() {
    let f = Fixture::new("g8");
    f.write("scene.json", SCENE_OK);
    let holder = TcpListener::bind("0.0.0.0:0").unwrap();
    let port = holder.local_addr().unwrap().port().to_string();
    let dir = f.dir_arg();
    let args = [
        "start",
        "--dir",
        &dir,
        "--port",
        &port,
        "--skip-build",
        "--no-watch",
    ];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), &format!("port {port} is already in use"));
    assert!(stderr_of(&out).contains("--port"));
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g9_headless_key_requires_explicit_target() {
    let f = Fixture::new("g9");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let key = (
        "DCL_PRIVATE_KEY",
        "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    );
    let dir = f.dir_arg();
    let args = ["deploy", "--dir", &dir, "--skip-build"];
    let out = run(&args, &[key]);
    assert_contract(&out, f.path(), "no deploy target given");
    let err = stderr_of(&out);
    assert!(err.contains("--target"));
    assert!(err.contains("DCL_SCENE_CLI_TARGET_SERVER"));
    assert_verbose_chain(&args, &[key]);
}

#[test]
fn g13_linker_always_prints_the_signing_url() {
    let f = Fixture::new("g13");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let envs = [("DCL_SCENE_CLI_LINKER_TIMEOUT_SECS", "1")];
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target-content",
        "http://127.0.0.1:9",
        "--no-browser",
    ];
    let out = run(&args, &envs);
    assert_contract(&out, f.path(), "no signature arrived");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("http://localhost:"),
        "signing URL missing from stdout: {stdout}"
    );
    assert!(stderr_of(&out).contains("DCL_SCENE_CLI_LINKER_TIMEOUT_SECS"));
}

#[test]
fn g10_content_server_unreachable() {
    let f = Fixture::new("g10");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let key = (
        "DCL_PRIVATE_KEY",
        "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    );
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target-content",
        "http://127.0.0.1:9",
    ];
    let out = run(&args, &[key]);
    assert_contract(&out, f.path(), "could not reach the content server");
    assert!(stderr_of(&out).contains("--target-content"));
    assert_verbose_chain(&args, &[key]);
}

#[test]
fn g11_no_parcels() {
    let f = Fixture::new("g11");
    f.write(
        "scene.json",
        r#"{"main":"bin/index.js","runtimeVersion":"7"}"#,
    );
    f.write("bin/index.js", "module.exports = {}\n");
    let dir = f.dir_arg();
    let args = ["deploy", "--dir", &dir, "--skip-build", "--dry-run"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "declares no parcels");
    assert!(stderr_of(&out).contains("\"parcels\": [\"0,0\"]"));
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g14_init_non_empty_dir() {
    let f = Fixture::new("g14");
    f.write("existing.txt", "already here");
    let dir = f.dir_arg();
    let args = ["init", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "the target directory is not empty");
    let err = stderr_of(&out);
    assert!(err.contains("--yes"), "stderr: {err}");
    assert!(err.contains("mkdir my-scene"), "stderr: {err}");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g15_init_target_is_a_file() {
    let f = Fixture::new("g15");
    f.write("blocker.txt", "x");
    let target = f.path().join("blocker.txt").display().to_string();
    let args = ["init", "--dir", &target];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "is a file, not a directory");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g16_pack_needs_a_wearable_json() {
    let f = Fixture::new("g16");
    f.write("scene.json", SCENE_OK);
    let dir = f.dir_arg();
    let args = ["pack", "--dir", &dir, "--skip-build"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "not a smart wearable");
    assert!(
        stderr_of(&out).contains("init --project smart-wearable"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g17_pack_malformed_wearable_json() {
    let f = Fixture::new("g17");
    f.write("scene.json", SCENE_OK);
    f.write("wearable.json", "{oops");
    let dir = f.dir_arg();
    let args = ["pack", "--dir", &dir, "--skip-build"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "wearable.json is not valid JSON");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g18_pack_names_the_broken_field() {
    let f = Fixture::new("g18");
    f.write("scene.json", SCENE_OK);
    f.write(
        "wearable.json",
        r#"{"name":"Test","rarity":"shiny","data":{"category":"eyewear","representations":[]}}"#,
    );
    let dir = f.dir_arg();
    let args = ["pack", "--dir", &dir, "--skip-build"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "\"shiny\", which is not a rarity");
    assert!(
        stderr_of(&out).contains("unique, mythic"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g19_pack_oversize_warns_but_still_packs() {
    let f = Fixture::new("g19");
    f.write("scene.json", SCENE_OK);
    f.write("wearable.json", WEARABLE_OK);
    f.write_bytes("model.glb", &vec![0x47u8; 3_000_000]);
    f.write("bin/index.js", "module.exports = {}\n");
    let dir = f.dir_arg();
    let args = ["pack", "--dir", &dir, "--skip-build"];
    let out = run(&args, &[]);
    let err = stderr_of(&out);
    assert!(
        out.status.success(),
        "pack should still succeed\nstderr: {err}"
    );
    assert!(err.contains("2097152"), "stderr: {err}");
    assert!(err.contains(".dclignore"), "stderr: {err}");
    assert!(f.path().join("smart-wearable.zip").is_file());
}

#[test]
fn g20_workspace_missing_member() {
    let f = Fixture::new("g20");
    f.write("dcl-workspace.json", r#"{"folders":[{"path":"missing"}]}"#);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "does not exist");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g21_workspace_empty_folders() {
    let f = Fixture::new("g21");
    f.write("dcl-workspace.json", r#"{"folders":[]}"#);
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "must list at least one folder");
    assert!(
        stderr_of(&out).contains(r#"{ "folders": [ { "path": "scene-a" }"#),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g22_deploy_at_workspace_root() {
    let f = Fixture::new("g22");
    f.write("dcl-workspace.json", r#"{"folders":[{"path":"scene-a"}]}"#);
    f.write("scene-a/scene.json", SCENE_OK);
    let dir = f.dir_arg();
    let args = ["deploy", "--dir", &dir, "--skip-build", "--dry-run"];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "workspace root, not a single scene");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g23_tunnel_url_invalid() {
    let f = Fixture::new("g23");
    f.write("scene.json", SCENE_OK);
    let dir = f.dir_arg();
    let args = [
        "start",
        "--dir",
        &dir,
        "--skip-build",
        "--no-watch",
        "--tunnel",
        "ftp://x",
    ];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "invalid --tunnel URL");
    assert!(
        stderr_of(&out).contains("--tunnel help"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

/// pids of every abgen running out of `root`, which is one preview server's
/// private cache directory (the embedded abgen is unpacked below it) — so the
/// answer is that server's sidecars and nobody else's.
#[cfg(unix)]
fn sidecars_under(root: &Path) -> Vec<i32> {
    let needle = root.to_string_lossy().into_owned();
    let out = Command::new("ps")
        .args(["-Ao", "pid=,command="])
        .output()
        .expect("ps");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.contains(&needle) && l.contains("abgen"))
        .filter_map(|l| l.split_whitespace().next()?.parse().ok())
        .collect()
}

#[test]
fn g24_tunnel_unreachable_warns_and_keeps_serving() {
    let f = Fixture::new("g24");
    f.write("scene.json", SCENE_OK);
    let cache = f.path().join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    let dir = f.dir_arg();
    let mut cmd = cli(
        &[
            "start",
            "--dir",
            &dir,
            "--port",
            "0",
            "--skip-build",
            "--no-watch",
            "--tunnel",
            "ws://127.0.0.1:9",
        ],
        &[],
    );
    cmd.env("XDG_CACHE_HOME", &cache);
    let mut child = cmd.spawn().unwrap();
    let mut out = Tail::spawn(child.stdout.take().unwrap());
    let mut err = Tail::spawn(child.stderr.take().unwrap());

    if !err.wait_for("warning: tunnel connection failed", CHILD_TIMEOUT) {
        let exited = child.try_wait().unwrap();
        terminate(&mut child);
        panic!(
            "no tunnel warning (the preview server {}), and the server must keep \
             serving while the tunnel retries\nstdout: {}\nstderr: {}",
            match exited {
                Some(status) => format!("exited: {status}"),
                None => format!("still running after {CHILD_TIMEOUT:?}"),
            },
            out.text(),
            err.text()
        );
    }
    assert!(
        child.try_wait().unwrap().is_none(),
        "the preview server must keep serving while the tunnel retries"
    );

    #[cfg(unix)]
    let sidecars = {
        let pids = sidecars_under(&cache);
        assert!(
            !pids.is_empty(),
            "no abgen sidecar under {}: the orphan check below would assert nothing. \
             If `start` legitimately stopped spawning one, delete this block on purpose.\n\
             stdout: {}",
            cache.display(),
            out.text()
        );
        pids
    };

    terminate(&mut child);
    let err = String::from_utf8_lossy(&err.finish()).into_owned();
    let _ = out.finish();

    #[cfg(unix)]
    {
        let gone = common::wait::until_blocking(Duration::from_secs(20), || {
            sidecars_under(&cache).is_empty().then_some(())
        });
        assert!(
            gone.is_some(),
            "abgen {:?} outlived the preview server it belongs to (still {:?} after SIGTERM)",
            sidecars,
            sidecars_under(&cache)
        );
    }

    assert!(
        err.contains("warning: tunnel connection failed"),
        "stderr: {err}"
    );
    assert!(
        err.lines()
            .any(|l| l.trim_start().starts_with("\u{2192} try: ")),
        "no try line\nstderr: {err}"
    );
    assert!(err.contains("--tunnel help"), "stderr: {err}");
    assert!(!err.contains('\u{1b}'), "ANSI leaked\nstderr: {err}");
    assert!(!err.contains("os error"), "os error leaked\nstderr: {err}");
}

/// A cache directory that cannot hold the embedded abgen and livekit-server
/// (here: one other users can write) does not end `start`: each is unpacked
/// into the run's temporary folder and says so in one line that names the
/// directory, which nothing is written to.
#[cfg(unix)]
#[test]
fn g24b_an_unusable_cache_directory_does_not_end_start() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new("g24b");
    f.write("scene.json", SCENE_OK);
    let refused = f.path().join("cache/dcl-scene-cli");
    std::fs::create_dir_all(&refused).unwrap();
    std::fs::set_permissions(&refused, std::fs::Permissions::from_mode(0o777)).unwrap();
    let dir = f.dir_arg();
    let args = ["start", "--dir", &dir, "--port", "0", "--skip-build"];
    let mut cmd = cli(&[&args[..], &["--no-watch"]].concat(), &[]);
    cmd.env("XDG_CACHE_HOME", f.path().join("cache"));
    let mut child = cmd.spawn().unwrap();
    let mut out = Tail::spawn(child.stdout.take().unwrap());
    let mut err = Tail::spawn(child.stderr.take().unwrap());

    let ready = out.wait_for("Preview server ready", CHILD_TIMEOUT);
    let exited = child.try_wait().unwrap();
    terminate(&mut child);
    let err = String::from_utf8_lossy(&err.finish()).into_owned();
    let out = String::from_utf8_lossy(&out.finish()).into_owned();
    assert!(
        ready && exited.is_none(),
        "the preview did not come up (exit: {exited:?})\nstdout: {out}\nstderr: {err}"
    );
    let why = format!("{} can be written by other users", refused.display());
    let printed = format!("{out}{err}");
    let said: Vec<&str> = printed.lines().filter(|line| line.contains(&why)).collect();
    let about = |tool: &str| said.iter().filter(|line| line.contains(tool)).count();
    assert_eq!(about("abgen"), 1, "one line about abgen\n{printed}");
    if dcl_scene_cli::livekit_embed::present() {
        assert_eq!(about("livekit-server"), 1, "{printed}");
    }
    assert!(!err.contains("Error:"), "stderr: {err}");
    assert_eq!(std::fs::read_dir(&refused).unwrap().count(), 0);
}

/// With no folder to be had at all (the cache directory is refused and the
/// temp directory is not there), `start` still comes up: each tool gets one
/// line that says what is off or what runs in its place, with the cause.
#[cfg(unix)]
#[test]
fn g24c_no_folder_at_all_does_not_end_start_either() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new("g24c");
    f.write("scene.json", SCENE_OK);
    let refused = f.path().join("cache/dcl-scene-cli");
    std::fs::create_dir_all(&refused).unwrap();
    std::fs::set_permissions(&refused, std::fs::Permissions::from_mode(0o777)).unwrap();
    let dir = f.dir_arg();
    let args = ["start", "--dir", &dir, "--port", "0", "--skip-build"];
    let mut cmd = cli(&[&args[..], &["--no-watch"]].concat(), &[]);
    cmd.env("XDG_CACHE_HOME", f.path().join("cache"));
    cmd.env("TMPDIR", f.path().join("no-such-folder"));
    cmd.env_remove("ABGEN_BIN");
    cmd.env_remove(dcl_scene_cli::livekit_server::BIN_ENV);
    let mut child = cmd.spawn().unwrap();
    let mut out = Tail::spawn(child.stdout.take().unwrap());
    let mut err = Tail::spawn(child.stderr.take().unwrap());

    let ready = out.wait_for("Preview server ready", CHILD_TIMEOUT);
    let exited = child.try_wait().unwrap();
    terminate(&mut child);
    let err = String::from_utf8_lossy(&err.finish()).into_owned();
    let out = String::from_utf8_lossy(&out.finish()).into_owned();
    assert!(
        ready && exited.is_none(),
        "the preview did not come up (exit: {exited:?})\nstdout: {out}\nstderr: {err}"
    );
    let why = format!("{} can be written by other users", refused.display());
    let said: Vec<&str> = err.lines().filter(|line| line.contains(&why)).collect();
    let about = |tool: &str, off: &str| {
        let lines = said.iter().filter(|line| line.contains(tool));
        let lines: Vec<_> = lines.collect();
        assert_eq!(lines.len(), 1, "one line about {tool}\nstderr: {err}");
        let on_path = format!("PATH has no {tool}");
        let stands_in = lines[0].contains("in its place");
        assert!(
            stands_in || (lines[0].starts_with(off) && lines[0].contains(&on_path)),
            "{}",
            lines[0]
        );
    };
    about("abgen", "asset bundles off");
    if dcl_scene_cli::livekit_embed::present() {
        about("livekit-server", "voice off");
    }
    assert!(!err.contains("Error:"), "stderr: {err}");
    assert_eq!(std::fs::read_dir(&refused).unwrap().count(), 0);
    assert!(!f.path().join("no-such-folder").exists());
}

#[test]
fn start_tolerates_skip_install_flag() {
    let f = Fixture::new("skipinstall");
    let dir = f.dir_arg();
    let out = run(
        &[
            "start",
            "--dir",
            &dir,
            "--skip-install",
            "--skip-build",
            "--no-watch",
            "--port",
            "0",
        ],
        &[],
    );
    let err = stderr_of(&out);
    assert!(
        !err.contains("unexpected argument"),
        "clap rejected --skip-install\nstderr: {err}"
    );
    assert!(err.contains("not a Decentraland scene"), "stderr: {err}");
}

#[test]
fn g25_target_and_target_content_conflict() {
    let f = Fixture::new("g25");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target",
        "peer.decentraland.org",
        "--target-content",
        "http://127.0.0.1:9",
    ];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "pass the target once");
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g26_catalyst_about_probe_failure() {
    let f = Fixture::new("g26");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target",
        "127.0.0.1:9",
    ];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "could not resolve the catalyst");
    assert!(
        stderr_of(&out).contains("with the scheme"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g27_malformed_private_key_env() {
    let f = Fixture::new("g27");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let key = ("DCL_PRIVATE_KEY", "not-a-key");
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target-content",
        "http://127.0.0.1:9",
    ];
    let out = run(&args, &[key]);
    assert_contract(&out, f.path(), "DCL_PRIVATE_KEY is not a valid private key");
    assert!(
        stderr_of(&out).contains("64 hex chars"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[key]);
}

#[test]
fn g28_sign_key_file_missing() {
    let f = Fixture::new("g28");
    f.write("scene.json", SCENE_OK);
    f.write("bin/index.js", "module.exports = {}\n");
    let missing = f.path().join("no-such-key").display().to_string();
    let dir = f.dir_arg();
    let args = [
        "deploy",
        "--dir",
        &dir,
        "--skip-build",
        "--target-content",
        "http://127.0.0.1:9",
        "--sign-key",
        &missing,
    ];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "could not read the key file");
    assert!(
        stderr_of(&out).contains("--sign-key"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[test]
fn g29_main_is_not_a_js_bundle() {
    let f = Fixture::new("g29");
    f.write(
        "scene.json",
        r#"{"main":"src/index.ts","runtimeVersion":"7"}"#,
    );
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "must be a .js bundle path");
    assert!(
        stderr_of(&out).contains("bin/index.js"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

#[cfg(not(feature = "rolldown"))]
#[test]
fn g30_rolldown_backend_needs_the_feature() {
    let f = Fixture::new("g30");
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    f.mkdir("node_modules/@dcl/sdk");
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "without the rolldown backend");
    assert!(
        stderr_of(&out).contains("--features rolldown"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

/// A world scene with no target resolves to the public worlds server instead
/// of refusing. The additive default keeps the run hermetic (no overwrite probe
/// of the real server) and the 1s linker timeout is what ends it.
#[test]
fn g31_world_deploy_defaults_to_the_public_worlds_server() {
    let f = Fixture::new("g31");
    f.write("scene.json", SCENE_WORLD);
    f.write("bin/index.js", "module.exports = {}\n");
    let envs = [("DCL_SCENE_CLI_LINKER_TIMEOUT_SECS", "1")];
    let dir = f.dir_arg();
    let args = ["deploy", "--dir", &dir, "--skip-build", "--no-browser"];
    let out = run(&args, &envs);
    assert_contract(&out, f.path(), "no signature arrived");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("worlds-content-server.decentraland.org"),
        "worlds default missing from stdout: {stdout}"
    );
}

#[test]
fn g32_dir_does_not_exist() {
    let f = Fixture::new("g32");
    let missing = f.path().join("nope").display().to_string();
    let args = ["build", "--dir", &missing];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "does not exist");
    assert!(
        stderr_of(&out).contains("--dir"),
        "stderr: {}",
        stderr_of(&out)
    );
    assert_verbose_chain(&args, &[]);
}

/// The scene checkout t2/t6 borrow a real `node_modules` from. Goes through the
/// testgate rather than `expect`, so `--include-ignored` without the variable
/// fails naming it and the opt-out instead of unwrapping. Unix only, like t2/t6:
/// they link the borrowed `node_modules` in by symlink.
#[cfg(unix)]
fn provisioned_scene() -> Option<PathBuf> {
    common::env::require_env("DCL_SCENE_CLI_TEST_SCENE").map(PathBuf::from)
}

#[cfg(unix)]
#[test]
#[ignore = "needs DCL_SCENE_CLI_TEST_SCENE: an installed scene checkout to borrow node_modules from, so the real compiler runs; see docs/testing.md"]
fn t2_syntax_error_renders_code_frame() {
    let Some(src) = provisioned_scene() else {
        return;
    };
    let f = Fixture::new("t2");
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    f.write("src/index.ts", "export function main() { const x = = 1 }\n");
    std::os::unix::fs::symlink(src.join("node_modules"), f.path().join("node_modules")).unwrap();
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "build failed");
    assert!(
        stderr_of(&out).contains("src/index.ts:1:") && stderr_of(&out).contains("const x = = 1"),
        "no source location and code frame: {}",
        stderr_of(&out)
    );
}

#[cfg(unix)]
#[test]
#[ignore = "needs DCL_SCENE_CLI_TEST_SCENE: an installed scene checkout to borrow node_modules from, so the real compiler runs; see docs/testing.md"]
fn t6_type_error_framing_and_skip_tip() {
    let Some(src) = provisioned_scene() else {
        return;
    };
    let f = Fixture::new("t6");
    f.write("scene.json", SCENE_OK);
    f.write("tsconfig.json", TSCONFIG);
    f.write(
        "src/index.ts",
        "export function main() { const x: number = 'nope'; return x }\n",
    );
    std::os::unix::fs::symlink(src.join("node_modules"), f.path().join("node_modules")).unwrap();
    let dir = f.dir_arg();
    let args = ["build", "--dir", &dir];
    let out = run(&args, &[]);
    assert_contract(&out, f.path(), "type check failed");
    assert!(stderr_of(&out).contains("--skip-type-check"));
}

/// What `start` listens on is what its options ask for: a plain `start`
/// takes no connection on this machine's LAN address, and `--lan` answers a
/// request for it.
#[cfg(unix)]
#[test]
fn g33_a_plain_start_does_not_answer_the_lan_address_and_lan_does() {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream, UdpSocket};
    // The address a packet to another network would leave from: none is sent.
    let routed = UdpSocket::bind(("0.0.0.0", 0)).and_then(|socket| {
        socket.connect(("192.0.2.1", 9))?;
        socket.local_addr()
    });
    let lan = match routed {
        Ok(addr) if !addr.ip().is_loopback() && !addr.ip().is_unspecified() => addr.ip(),
        other => {
            let detail = format!("the route out of this machine gives {other:?}");
            return common::testgate::unavailable("a LAN address on this machine", &detail)
                .unwrap_or(());
        }
    };
    for (flags, answers) in [(&[][..], false), (&["--lan"][..], true)] {
        let f = Fixture::new("g33");
        f.write("scene.json", SCENE_OK);
        let dir = f.dir_arg();
        let common = ["start", "--dir", &dir, "--port", "0", "--skip-build"];
        let quiet = ["--no-watch", "--no-livekit", "--no-asset-bundles"];
        let mut child = cli(&[&common[..], &quiet[..], flags].concat(), &[])
            .spawn()
            .unwrap();
        let out = Tail::spawn(child.stdout.take().unwrap());
        let ready = out.wait_for("Preview server ready", CHILD_TIMEOUT)
            && out.wait_for("Local:", CHILD_TIMEOUT);
        let text = out.text();
        let port: Option<u16> = text.lines().find_map(|line| {
            let local = line.trim().strip_prefix("Local:")?.trim();
            local.strip_prefix("http://127.0.0.1:")?.trim().parse().ok()
        });
        let about = |ip| -> Option<String> {
            let to = SocketAddr::new(ip, port?);
            let mut socket = TcpStream::connect_timeout(&to, Duration::from_secs(3)).ok()?;
            let request = format!("GET /about HTTP/1.0\r\nHost: {to}\r\n\r\n");
            socket.write_all(request.as_bytes()).ok()?;
            let mut answer = String::new();
            socket.read_to_string(&mut answer).ok()?;
            answer.split_whitespace().nth(1).map(str::to_string)
        };
        let on_loopback = about(std::net::Ipv4Addr::LOCALHOST.into());
        let on_lan = about(lan);
        terminate(&mut child);
        assert!(ready && port.is_some(), "{flags:?}: no preview\n{text}");
        assert_eq!(on_loopback.as_deref(), Some("200"), "{flags:?}\n{text}");
        let expected = answers.then(|| "200".to_string());
        assert_eq!(on_lan, expected, "{flags:?}: {lan}:{port:?}\n{text}");
    }
}
