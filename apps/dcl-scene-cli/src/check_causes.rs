//! Why a type check failed, when what is installed explains it and no edit
//! of the scene's code does.
//!
//! The compiler's report names the modules it could not find, and the scene's
//! folder says why. The kinds, in the order [`find`] looks for them (the first
//! one found is the cause: an install changes what else the next build
//! reports):
//!
//! - a package that package.json lists (`dependencies`, `devDependencies`;
//!   the optional and peer sections are not read) has no folder in
//!   node_modules: the install was never run, or it is not whole. The package
//!   of types counts for the name it types (`@types/node` for `node`);
//! - node_modules is the vendored SDK and the compiler did not find a module
//!   that copy declares: the scene's tsconfig.json does not load the SDK's
//!   types, which come through `"types": ["@dcl/js-runtime"]` of the SDK's
//!   own tsconfig;
//! - the installed `@dcl/sdk` has no such entry (`@dcl/sdk/cast`) or system
//!   module (`~system/SceneCredits`): the scene was written for another SDK
//!   build, whichever way this one was installed. Only a name this CLI knows
//!   some SDK build to have, and that the installed one does not hold, is
//!   that: a name that is mistyped, or a path into the SDK's folders, is the
//!   scene's error;
//! - node_modules is the vendored SDK
//!   ([`crate::init::restore_missing_node_modules`], and what `init` writes),
//!   a reduced copy, and the scene imports a part of an SDK install that the
//!   copy does not declare ([`known_sdk_part`]), or one of its packages,
//!   which the copy holds without its types (TS7016).
//!
//! What the vendored copy holds is read from the copy: its modules are the
//! ambient declarations of its `@dcl/js-runtime` ([`vendored_declares`]), not
//! files under `@dcl/sdk`.
//!
//! [`find`] gives the kind, the names and what the steps need ([`Install`]):
//! the words are made where the error is printed ([`Cause::what`],
//! [`Cause::steps`]) from the cause alone, and the steps stand where the step
//! about the type errors would. A package manager run over the vendored copy
//! keeps parts of it (npm keeps a folder whose version is the one asked for;
//! pnpm links its own beside the copy's), so every step that installs over
//! the copy removes node_modules first. With no such module in the report the
//! errors are the scene's: nothing here is the cause, whatever SDK is
//! installed.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// What a failed check comes from, when that is not the scene's code. Each
/// name is text of the scene's files, made safe for one line of an error.
#[derive(Debug, PartialEq, Eq)]
pub enum Cause {
    /// Packages that package.json lists and node_modules has no folder for.
    NotInstalled {
        names: BTreeSet<String>,
        install: Install,
    },
    /// Modules the vendored SDK in node_modules declares, and the compiler did
    /// not find: tsconfig.json does not load that SDK's types.
    TypesNotLoaded(BTreeSet<String>),
    /// Entries of `@dcl/sdk` (`@dcl/sdk/cast`) and system modules
    /// (`~system/SceneCredits`) that the installed SDK, of this version, does
    /// not have.
    SdkLacks {
        version: String,
        modules: BTreeSet<String>,
        install: Install,
    },
    /// Parts of an SDK install that the vendored SDK in node_modules does not
    /// declare.
    VendoredSdkLacks {
        parts: BTreeSet<String>,
        install: Install,
    },
}

/// What a step that installs needs to say, read once when the cause is found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Install {
    /// The install command of the scene's package manager.
    command: &'static str,
    /// The version of the vendored SDK, when node_modules holds it.
    vendored: Option<String>,
    /// What package.json asks for as `@dcl/sdk`.
    asked: Option<String>,
}

impl Install {
    pub fn of(root: &Path) -> Self {
        Install {
            command: install_command(root),
            vendored: crate::init::vendored_sdk_in_use(root),
            asked: crate::init::asked_sdk(root).map(clean),
        }
    }

    /// The install, as a step begins: over the vendored copy the folder goes
    /// first, since a package manager keeps parts of what it finds there.
    fn run(&self) -> String {
        match self.vendored {
            Some(_) => format!("remove node_modules, then run {}", self.command),
            None => format!("run {}", self.command),
        }
    }

    /// What package.json asks for, when it is not the vendored version.
    fn asked_another(&self) -> Option<&str> {
        let asked = self.asked.as_deref()?;
        (Some(asked) != self.vendored.as_deref()).then_some(asked)
    }

    /// That node_modules holds the vendored SDK, and what package.json asks
    /// for when that is spelled otherwise. None for any other install.
    fn copy(&self) -> Option<String> {
        let version = self.vendored.as_deref()?;
        let asked = match self.asked_another() {
            Some(asked) => format!("; package.json asks for @dcl/sdk {asked}"),
            None => String::new(),
        };
        Some(format!(
            "node_modules holds the vendored @dcl/sdk of dcl-scene-cli ({version}){asked}"
        ))
    }
}

/// The tsconfig the SDK ships for scenes: it loads the SDK's types.
const SDK_TSCONFIG: &str = "@dcl/sdk/types/tsconfig.ecs7.json";

/// The step every cause ends with: the errors an install does not clear.
const THEN_THE_REST: &str = "fix any type error the build still reports after that";

/// The cause of the compiler's `report` for the scene at `root`, or None when
/// nothing but the scene's code explains it.
pub fn find(root: &Path, report: &str) -> Option<Cause> {
    let report = crate::start::ansi::strip(report);
    let unresolved = unresolved(&report);
    let install = Install::of(root);

    let listed = crate::init::missing_dependencies(root);
    let names: BTreeSet<String> = unresolved
        .iter()
        .filter_map(|specifier| imported_package(specifier))
        .flat_map(|package| [package.to_string(), types_package(package)])
        .filter(|package| listed.iter().any(|dep| dep.name == *package))
        .filter(|package| !installed_above(root, package))
        .map(clean)
        .collect();
    if !names.is_empty() {
        return Some(Cause::NotInstalled { names, install });
    }

    if install.vendored.is_some() {
        let declared: BTreeSet<String> = unresolved
            .iter()
            .filter(|specifier| vendored_declares(specifier))
            .map(clean)
            .collect();
        if !declared.is_empty() {
            return Some(Cause::TypesNotLoaded(declared));
        }
    }

    let sdk = installed_sdk(root);
    let has = |specifier: &str| match (&install.vendored, &sdk) {
        (Some(_), _) => Some(vendored_declares(specifier)),
        (None, Some(sdk)) => match specifier.strip_prefix("@dcl/sdk/") {
            Some(entry) => Some(sdk_has_entry(sdk, entry)),
            None => runtime_declares(sdk, specifier),
        },
        (None, None) => None,
    };
    let modules: BTreeSet<String> = unresolved
        .iter()
        .filter(|specifier| of_an_sdk_build(specifier))
        .filter(|specifier| has(specifier) == Some(false))
        .map(clean)
        .collect();
    let version = sdk.and_then(|sdk| crate::init::manifest_version_at(&sdk.join("package.json")));
    if let Some(version) = version
        && !modules.is_empty()
    {
        return Some(Cause::SdkLacks {
            version: clean(&version),
            modules,
            install,
        });
    }

    install.vendored.as_ref()?;
    let of_sdk = sdk_packages();
    let parts = unresolved
        .iter()
        // An entry of the SDK or a system module is the case above, or the
        // scene's own error.
        .filter(|specifier| !specifier.starts_with("@dcl/sdk/"))
        // None of these is one the copy declares: that is the case of the
        // types that are not loaded, above.
        .filter(|specifier| known_sdk_part(specifier, &of_sdk))
        .map(clean);
    // A package the copy holds as JavaScript alone: an install has its types.
    let untyped = untyped(&report).into_iter();
    let untyped = untyped
        .filter(|package| of_sdk.contains(package) && !vendored_declares(package))
        .map(|package| format!("the types of {}", clean(package)));
    let parts: BTreeSet<String> = parts.chain(untyped).collect();
    (!parts.is_empty()).then_some(Cause::VendoredSdkLacks { parts, install })
}

/// The system modules an SDK install declares (`~system/Runtime`): those of
/// `@dcl/js-runtime` as this repository builds it, one per kernel API of the
/// protocol that the SDK exposes. A published SDK declares fewer.
const SYSTEM_MODULES: &[&str] = &[
    "AdaptationLayerHelper",
    "CommsApi",
    "CommunicationsController",
    "EngineApi",
    "EnvironmentApi",
    "EthereumController",
    "Players",
    "PortableExperiences",
    "RestrictedActions",
    "Runtime",
    "Scene",
    "SceneCredits",
    "SceneStorage",
    "SignedFetch",
    "Testing",
    "UserActionModule",
    "UserIdentity",
];

/// `specifier` is a module some SDK build has under exactly this name: an
/// entry of `@dcl/sdk` that the SDK chunk serves, or a system module.
fn of_an_sdk_build(specifier: &str) -> bool {
    match specifier.strip_prefix("~system/") {
        Some(module) => SYSTEM_MODULES.contains(&module),
        None => specifier.starts_with("@dcl/sdk/") && crate::split::is_registry_key(specifier),
    }
}

/// `specifier` is a part of an SDK install under a name this CLI knows: a
/// module the SDK chunk serves, or one of the packages `of_sdk` (what an
/// `@dcl/sdk` install brings) by its own name. Any other name under the same
/// prefixes may be mistyped, or a path into a package's folders: nothing here
/// says an install has it. `react` is not one: an SDK install brings the
/// package without its types, so the compiler finds no more there.
fn known_sdk_part(specifier: &str, of_sdk: &BTreeSet<String>) -> bool {
    !specifier.starts_with("~system/")
        && specifier != "react"
        && (crate::split::is_registry_key(specifier) || of_sdk.contains(specifier))
}

/// `specifier` is under a prefix of the SDK: a system module, a module of
/// the SDK chunk, or a package of `of_sdk` and what is below it.
fn under_the_sdk(specifier: &str, of_sdk: &BTreeSet<String>) -> bool {
    specifier.starts_with("~system/")
        || specifier.starts_with("~sdk/")
        || imported_package(specifier).is_some_and(|package| of_sdk.contains(package))
}

/// The vendored copy declares the module `specifier`: its `@dcl/sdk` folder
/// holds no entry files, and every module it has is an ambient declaration of
/// its `@dcl/js-runtime`.
fn vendored_declares(specifier: &str) -> bool {
    static DECLARED: std::sync::OnceLock<BTreeSet<String>> = std::sync::OnceLock::new();
    let declared = DECLARED.get_or_init(|| {
        use std::io::Read;
        let mut types = String::new();
        if let Ok(mut archive) = crate::init::open_vendored_archive()
            && let Ok(mut file) = archive.by_name("node_modules/@dcl/js-runtime/index.d.ts")
        {
            let _ = file.read_to_string(&mut types);
        }
        declared_modules(&types)
    });
    declared.contains(specifier)
}

/// The names of the `declare module "<name>"` statements of `types`.
fn declared_modules(types: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for (_, rest) in types
        .match_indices("declare module ")
        .map(|(at, m)| (at, &types[at + m.len()..]))
    {
        let Some(quote) = rest.chars().next().filter(|c| "'\"".contains(*c)) else {
            continue;
        };
        if let Some(name) = rest[1..].split(quote).next() {
            names.insert(name.to_string());
        }
    }
    names
}

/// The `@dcl/sdk` the scene resolves: the nearest one in the node_modules of
/// the scene's folder and of the folders above it, as Node and `sdk-commands`
/// find it.
fn installed_sdk(root: &Path) -> Option<PathBuf> {
    root.ancestors()
        .map(|dir| dir.join("node_modules/@dcl/sdk"))
        .find(|sdk| sdk.join("package.json").is_file())
}

/// The SDK at `sdk` has something at `entry`: a module, its types or a
/// folder.
fn sdk_has_entry(sdk: &Path, entry: &str) -> bool {
    [
        format!("{entry}.js"),
        format!("{entry}.d.ts"),
        entry.to_string(),
    ]
    .iter()
    .any(|file| sdk.join(file).exists())
}

/// Whether the `@dcl/js-runtime` installed with the SDK at `sdk` declares the
/// system module `specifier`. None when its types are not found: nothing
/// then says what that SDK has.
fn runtime_declares(sdk: &Path, specifier: &str) -> Option<bool> {
    let linked = std::fs::canonicalize(sdk).ok();
    let beside = |sdk: &Path| sdk.parent().map(|scope| scope.join("js-runtime"));
    let runtime = [
        beside(sdk),
        linked.as_deref().and_then(beside),
        Some(sdk.join("node_modules/@dcl/js-runtime")),
    ]
    .into_iter()
    .flatten()
    .find(|runtime| runtime.join("package.json").is_file())?;
    let mut declared = BTreeSet::new();
    for entry in std::fs::read_dir(&runtime).ok()?.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().ends_with(".d.ts")
            && let Ok(types) = std::fs::read_to_string(entry.path())
        {
            declared.extend(declared_modules(&types));
        }
    }
    (!declared.is_empty()).then(|| declared.contains(specifier))
}

impl Cause {
    /// What the headline says after the count of errors.
    pub fn what(&self) -> String {
        match self {
            Cause::NotInstalled { names, .. } => match names.len() {
                1 => format!("{} is not installed", list(names)),
                _ => format!("{} are not installed", list(names)),
            },
            Cause::TypesNotLoaded(modules) => format!(
                "tsconfig.json does not load the types of the @dcl/sdk in node_modules, which \
                 declare {}",
                list(modules)
            ),
            Cause::SdkLacks {
                version, modules, ..
            } => sdk_lacks(version, modules),
            Cause::VendoredSdkLacks { parts, .. } => {
                format!("the @dcl/sdk in node_modules does not have {}", list(parts))
            }
        }
    }

    /// What to do about it, first step first. Never empty.
    pub fn steps(&self) -> Vec<String> {
        let first = match self {
            Cause::NotInstalled { names, install } => {
                let them = match names.len() {
                    1 => "it",
                    _ => "them",
                };
                let mut first = format!(
                    "{}, then build again: package.json lists {} and node_modules does not \
                     have {them}",
                    install.run(),
                    list(names)
                );
                if let Some(copy) = install.copy() {
                    first.push_str(&format!(" ({copy})"));
                }
                first
            }
            Cause::TypesNotLoaded(_) => format!(
                "add \"extends\": \"{SDK_TSCONFIG}\" to tsconfig.json, then build again: that \
                 file names the SDK's types"
            ),
            Cause::SdkLacks { install, .. } => match (install.copy(), install.asked_another()) {
                // The install brings the SDK package.json asks for, another
                // one than the copy.
                (Some(copy), Some(_)) => format!("{}, then build again: {copy}", install.run()),
                // The copy is the version package.json asks for: an install
                // of that version has no more entries than the copy.
                (Some(copy), None) => format!(
                    "remove node_modules and install the @dcl/sdk build this scene was written \
                     for, then build again: {copy}, the version package.json asks for"
                ),
                (None, _) => {
                    let asked = match &install.asked {
                        Some(asked) => format!(" (package.json asks for @dcl/sdk {asked})"),
                        None => String::new(),
                    };
                    format!(
                        "install the @dcl/sdk build this scene was written for{asked}, then \
                         build again"
                    )
                }
            },
            Cause::VendoredSdkLacks { install, .. } => {
                let copy = install.copy().unwrap_or_default();
                format!(
                    "{}, then build again: {copy}, and that copy is a reduced one",
                    install.run()
                )
            }
        };
        vec![first, THEN_THE_REST.to_string()]
    }
}

/// A step for a failed check that has no [`Cause`], on a scene that is
/// checked against the vendored SDK, when an error can come from that copy:
/// package.json asks for another SDK by name, or the `report` has a module
/// under the SDK's names that was not found, that the copy does not declare
/// and that [`find`] did not take for a part the copy lacks (it knows no such
/// name). It follows the step about the type errors and never stands in its
/// place: a range or a tag does not say which version it would install, and a
/// name this CLI does not know may be mistyped.
pub fn vendored_sdk_step(root: &Path, report: &str) -> Option<String> {
    let install = Install::of(root);
    let copy = install.copy()?;
    let of_sdk = sdk_packages();
    let names_the_sdk = || {
        unresolved(&crate::start::ansi::strip(report))
            .iter()
            .any(|specifier| under_the_sdk(specifier, &of_sdk) && !vendored_declares(specifier))
    };
    if install.asked_another().is_none() && !names_the_sdk() {
        return None;
    }
    Some(format!(
        "if an error is about the SDK, {} and build again: {copy}",
        install.run()
    ))
}

/// The line of a scene whose node_modules a build filled with the vendored
/// SDK while its package.json asks for another `@dcl/sdk`: how to get that
/// one.
pub(crate) fn install_over_the_copy(root: &Path) -> String {
    format!("remove node_modules and run {}", install_command(root))
}

/// For entries of `@dcl/sdk` alone, what sdk-commands says for the same scene
/// (`errors.bundle.sdk_entry_missing`), in one line; with a system module
/// among them, the modules by their names.
fn sdk_lacks(version: &str, modules: &BTreeSet<String>) -> String {
    let (it, them) = match modules.len() {
        1 => ("it", "it"),
        _ => ("them", "them"),
    };
    let entries: Option<BTreeSet<String>> = modules
        .iter()
        .map(|module| {
            module
                .strip_prefix("@dcl/sdk/")
                .map(|entry| format!("\"{entry}\""))
        })
        .collect();
    let Some(quoted) = entries else {
        return format!(
            "the installed @dcl/sdk {version} does not have {}: this scene was written for an \
             SDK build that has {them}, and builds only with that one",
            list(modules)
        );
    };
    let paths: Vec<&str> = modules.iter().map(String::as_str).collect();
    let entry = match modules.len() {
        1 => "entry",
        _ => "entries",
    };
    format!(
        "the installed @dcl/sdk {version} has no {} {entry} ({}): this scene was written for an \
         SDK build that has {it}, and builds only with that one",
        list(&quoted),
        paths.join(", ")
    )
}

/// The packages the vendored node_modules holds: what an `@dcl/sdk` install
/// brings.
fn sdk_packages() -> BTreeSet<String> {
    crate::init::open_vendored_archive()
        .map(|archive| crate::init::archive_packages(&archive))
        .unwrap_or_default()
}

/// Text of the scene's files as one line of an error can carry it: a name or
/// a range in package.json is whatever its author typed.
fn clean(text: impl AsRef<str>) -> String {
    crate::ux::sanitize(text.as_ref())
}

/// "a", "a and b", "a, b and c".
fn list(names: &BTreeSet<String>) -> String {
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    match names.split_last() {
        Some((last, [])) => last.to_string(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

/// The module and type-library names the compiler could not find, each once.
fn unresolved(report: &str) -> BTreeSet<String> {
    const NOT_FOUND: &[&str] = &[
        "error TS2307: Cannot find module '",
        "error TS2792: Cannot find module '",
        "error TS2688: Cannot find type definition file for '",
    ];
    let mut found = BTreeSet::new();
    for line in report.lines() {
        for marker in NOT_FOUND {
            let name = line
                .split_once(marker)
                .and_then(|(_, rest)| rest.split_once('\''));
            if let Some((name, _)) = name {
                found.insert(name.to_string());
            }
        }
    }
    found
}

/// The modules the compiler found as JavaScript with no declarations
/// (TS7016), each once.
fn untyped(report: &str) -> BTreeSet<String> {
    const MARKER: &str = "error TS7016: Could not find a declaration file for module '";
    let found = report.lines().filter_map(|line| {
        let (_, rest) = line.split_once(MARKER)?;
        Some(rest.split_once('\'')?.0.to_string())
    });
    found.collect()
}

/// The package an import names: `@scope/name` or `name`. None for a relative
/// or absolute path, a `~system/` module, a `#` import and a `node:` one.
fn imported_package(specifier: &str) -> Option<&str> {
    if specifier.starts_with(['.', '/', '~', '#']) || specifier.contains(':') {
        return None;
    }
    let parts = match specifier.starts_with('@') {
        true => 2,
        false => 1,
    };
    let end = specifier
        .match_indices('/')
        .nth(parts - 1)
        .map_or(specifier.len(), |(at, _)| at);
    (!specifier[..end].is_empty()).then_some(&specifier[..end])
}

/// The package that holds the types of `package`: `@types/node` for `node`,
/// `@types/babel__core` for `@babel/core`.
fn types_package(package: &str) -> String {
    match package.strip_prefix('@') {
        Some(scoped) => format!("@types/{}", scoped.replace('/', "__")),
        None => format!("@types/{package}"),
    }
}

/// `package` has a folder in the node_modules of a folder above the scene,
/// where a workspace keeps what its members share.
fn installed_above(root: &Path, package: &str) -> bool {
    root.ancestors().skip(1).any(|dir| {
        dir.join("node_modules")
            .join(package)
            .join("package.json")
            .is_file()
    })
}

/// The lock files a package manager writes, with its install command. In one
/// folder the first that is there names the manager.
const LOCK_FILES: &[(&str, &str)] = &[
    ("pnpm-lock.yaml", "pnpm install"),
    ("yarn.lock", "yarn install"),
    ("bun.lock", "bun install"),
    ("bun.lockb", "bun install"),
    ("package-lock.json", "npm install"),
];

/// The install command of the package manager whose lock file the scene has,
/// in its folder or the nearest one above it that has any (a workspace keeps
/// one lock file at its root); npm's without one.
pub(crate) fn install_command(root: &Path) -> &'static str {
    let in_folder = |dir: &Path| {
        let mut here = LOCK_FILES.iter();
        here.find_map(|(lock, command)| dir.join(lock).is_file().then_some(*command))
    };
    root.ancestors()
        .find_map(in_folder)
        .unwrap_or("npm install")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Tmp;

    /// A scene whose node_modules is the one a build restores: the vendored
    /// SDK and its record, nothing else.
    fn restored(tag: &str, package_json: &str) -> Tmp {
        let scene = Tmp::new(tag);
        scene.write("package.json", package_json);
        crate::init::restore_missing_node_modules(&scene.0).unwrap();
        scene
    }

    /// A scene with an install some package manager made: its own SDK.
    fn installed(tag: &str, package_json: &str, sdk: &str) -> Tmp {
        let scene = Tmp::new(tag);
        scene.write("package.json", package_json);
        let manifest = format!(r#"{{ "version": "{sdk}" }}"#);
        scene.write("node_modules/@dcl/sdk/package.json", manifest);
        scene
    }

    fn vendored() -> String {
        crate::init::vendored_sdk_version()
    }

    /// What `init` writes: package.json asks for the vendored version itself.
    fn scaffold_package() -> String {
        format!(
            r#"{{ "devDependencies": {{ "@dcl/sdk": "{}" }} }}"#,
            vendored()
        )
    }

    fn names<const N: usize>(names: [&str; N]) -> BTreeSet<String> {
        names.into_iter().map(str::to_string).collect()
    }

    const NOT_FOUND: &str = "or its corresponding type declarations.";

    fn not_found(name: &str) -> String {
        format!("src/a.ts(1,25): error TS2307: Cannot find module '{name}' {NOT_FOUND}\n")
    }

    fn not_installed(cause: Option<Cause>) -> BTreeSet<String> {
        match cause {
            Some(Cause::NotInstalled { names, .. }) => names,
            other => panic!("not a NotInstalled: {other:?}"),
        }
    }

    fn sdk_lacks_of(cause: Option<Cause>) -> (String, BTreeSet<String>) {
        match cause {
            Some(Cause::SdkLacks {
                version, modules, ..
            }) => (version, modules),
            other => panic!("not an SdkLacks: {other:?}"),
        }
    }

    fn copy_lacks(cause: Option<Cause>) -> BTreeSet<String> {
        match cause {
            Some(Cause::VendoredSdkLacks { parts, .. }) => parts,
            other => panic!("not a VendoredSdkLacks: {other:?}"),
        }
    }

    #[test]
    fn a_listed_package_that_is_not_installed_is_the_cause() {
        let scene = restored(
            "causes-packages",
            r#"{ "dependencies": { "@dcl-sdk/utils": "^1.2.0", "cannon": "0.6.2" },
                 "devDependencies": { "@dcl/sdk": "latest" } }"#,
        );
        let report = format!(
            "src/item.ts(4,24): error TS2307: Cannot find module '@dcl-sdk/utils' {NOT_FOUND}\n\
             src/car.ts(1,20): error TS2307: Cannot find module 'cannon' {NOT_FOUND}\n\
             src/car.ts(9,3): error TS7006: Parameter 'e' implicitly has an 'any' type.\n"
        );
        let both = names(["@dcl-sdk/utils", "cannon"]);
        assert_eq!(not_installed(find(&scene.0, &report)), both);

        // An install some tool made, with one package missing: the same kind.
        scene.write("node_modules/cannon/package.json", "{}");
        std::fs::remove_file(scene.0.join(crate::init::ARCHIVE_MARKER)).unwrap();
        let one = names(["@dcl-sdk/utils"]);
        assert_eq!(not_installed(find(&scene.0, &report)), one);
    }

    /// The package of types is listed, and not the one it types: a type
    /// library that is not found (`types: ["node"]`) and a module whose types
    /// are missing both name it.
    #[test]
    fn a_listed_package_of_types_counts_for_the_name_it_types() {
        let package = r#"{ "dependencies": { "three": "0.160.0" },
            "devDependencies": { "@dcl/sdk": "7.35.2", "@types/node": "^20", "@types/three": "0.160.0",
                                 "@types/babel__core": "7" } }"#;
        let scene = installed("causes-types", package, "7.35.2");
        scene.write("node_modules/three/package.json", "{}");
        let report = format!(
            "error TS2688: Cannot find type definition file for 'node'.\n\
             src/a.ts(1,20): error TS2307: Cannot find module 'three' {NOT_FOUND}\n\
             src/a.ts(2,20): error TS2307: Cannot find module '@babel/core' {NOT_FOUND}\n\
             src/a.ts(3,20): error TS2307: Cannot find module 'lodash' {NOT_FOUND}\n"
        );
        let types = names(["@types/babel__core", "@types/node", "@types/three"]);
        assert_eq!(not_installed(find(&scene.0, &report)), types);
        assert_eq!(types_package("@babel/core"), "@types/babel__core");

        // Installed, they are no cause; `optionalDependencies` and
        // `peerDependencies` are not read.
        for package in ["@types/node", "@types/three", "@types/babel__core"] {
            scene.write(&format!("node_modules/{package}/package.json"), "{}");
        }
        assert_eq!(find(&scene.0, &report), None);
        let optional = r#"{ "optionalDependencies": { "lodash": "4" }, "peerDependencies": { "three": "*" } }"#;
        let scene = installed("causes-optional", optional, "7.35.2");
        assert_eq!(find(&scene.0, &report), None);
    }

    /// A package that is installed and still not found (its `exports`, a
    /// subpath that is not there), one package.json never listed and a file
    /// of the scene are the scene's to fix.
    #[test]
    fn an_import_that_an_install_would_not_fix_is_no_cause() {
        let scene = installed(
            "causes-own",
            r#"{ "dependencies": { "colyseus.js": "^0.15.0" }, "devDependencies": { "@dcl/sdk": "7.35.2" } }"#,
            "7.35.2",
        );
        scene.write("node_modules/colyseus.js/package.json", "{}");
        let report = format!(
            "src/a.ts(8,34): error TS2307: Cannot find module 'colyseus.js/lib/Client' {NOT_FOUND}\n\
             src/a.ts(9,34): error TS2307: Cannot find module 'left-pad' {NOT_FOUND}\n\
             src/a.ts(10,34): error TS2307: Cannot find module './gone' {NOT_FOUND}\n\
             src/a.ts(11,1): error TS2322: Type 'string' is not assignable to type 'number'.\n"
        );
        assert_eq!(find(&scene.0, &report), None);
    }

    /// An entry the installed SDK does not have is the cause whichever way
    /// that SDK was installed. What the vendored copy has is what it
    /// declares: `server` is there, `cast` is not.
    #[test]
    fn an_entry_the_installed_sdk_lacks_is_the_cause_for_any_install() {
        let report = format!(
            "src/server.ts(1,25): error TS2307: Cannot find module '@dcl/sdk/server' {NOT_FOUND}\n\
             src/server.ts(9,3): error TS7006: Parameter 'e' implicitly has an 'any' type.\n"
        );
        let package = r#"{ "devDependencies": { "@dcl/sdk": "auth-server" } }"#;
        let scene = installed("causes-entry-registry", package, "7.35.2");
        let lacks = sdk_lacks_of(find(&scene.0, &report));
        assert_eq!(lacks, ("7.35.2".to_string(), names(["@dcl/sdk/server"])));

        // The vendored SDK declares that entry: not found there, it is the
        // scene's tsconfig.json that does not load the SDK's types.
        let on_copy = restored("causes-entry-vendored", package);
        let not_loaded = Cause::TypesNotLoaded(names(["@dcl/sdk/server"]));
        assert_eq!(find(&on_copy.0, &report), Some(not_loaded));
        let cast = not_found("@dcl/sdk/cast");
        let lacks = sdk_lacks_of(find(&on_copy.0, &cast));
        assert_eq!(lacks, (vendored(), names(["@dcl/sdk/cast"])));

        // Two entries, each once.
        let both = format!(
            "{report}src/a.ts(2,25): error TS2307: Cannot find module '@dcl/sdk/players' {NOT_FOUND}\n\
             src/b.ts(2,25): error TS2307: Cannot find module '@dcl/sdk/players' {NOT_FOUND}\n"
        );
        let scene = installed("causes-entry-two", package, "7.1.0");
        let entries = names(["@dcl/sdk/players", "@dcl/sdk/server"]);
        let lacks = sdk_lacks_of(find(&scene.0, &both));
        assert_eq!(lacks, ("7.1.0".to_string(), entries));
    }

    /// A scene in a workspace resolves the SDK of the folder above it, as
    /// Node does: its entries are looked for there.
    #[test]
    fn the_sdk_is_the_nearest_one_above_the_scene() {
        let package = r#"{ "devDependencies": { "@dcl/sdk": "7.35.2" } }"#;
        let workspace = installed("causes-entry-above", "{}", "7.35.2");
        workspace.write("scenes/plaza/package.json", package);
        let scene = workspace.0.join("scenes/plaza");
        let report = not_found("@dcl/sdk/server");
        let lacks = sdk_lacks_of(find(&scene, &report));
        assert_eq!(lacks, ("7.35.2".to_string(), names(["@dcl/sdk/server"])));
        workspace.write("node_modules/@dcl/sdk/server/index.d.ts", "export {}\n");
        assert_eq!(find(&scene, &report), None);
    }

    /// The prefix of an import does not make it an entry the SDK lacks: a
    /// name no SDK build has, a path into the SDK's folders, and an entry that
    /// is on disk and still not found are the scene's errors, on an install of
    /// its own and on the vendored SDK.
    #[test]
    fn a_mistyped_or_deep_import_of_the_sdk_is_the_scene_s_error() {
        let report = format!(
            "src/a.ts(1,25): error TS2307: Cannot find module '@dcl/sdk/maths' {NOT_FOUND}\n\
             src/a.ts(2,25): error TS2307: Cannot find module '@dcl/sdk/src/players' {NOT_FOUND}\n\
             src/a.ts(3,25): error TS2307: Cannot find module '@dcl/sdk/server' {NOT_FOUND}\n"
        );
        let package = r#"{ "devDependencies": { "@dcl/sdk": "^7.20.0" } }"#;
        let scene = installed("causes-entry-typo", package, "7.35.2");
        scene.write("node_modules/@dcl/sdk/server/index.d.ts", "export {}\n");
        assert_eq!(find(&scene.0, &report), None);

        // The copy declares the modules of the SDK's `src` folder too.
        let only_typos = format!(
            "{}{}",
            not_found("@dcl/sdk/maths"),
            not_found("@dcl/sdk/src/player")
        );
        let scene = restored("causes-entry-typo-vendored", package);
        assert_eq!(find(&scene.0, &only_typos), None);
    }

    /// The vendored SDK is a reduced copy, and what it has is what its
    /// `@dcl/js-runtime` declares. A fresh clone whose tsconfig.json does not
    /// reach those types is not told the SDK lacks them; a part of an install
    /// the copy does not declare is the cause, on that copy alone.
    #[test]
    fn a_part_the_vendored_sdk_lacks_is_one_it_does_not_declare() {
        let package = r#"{ "devDependencies": { "@dcl/sdk": "^7.23.2" } }"#;
        let scene = restored("causes-sdk-types", package);
        let declared = format!(
            "error TS2688: Cannot find type definition file for '@dcl/sdk'.\n{}{}{}{}{}",
            not_found("~system/Runtime"),
            not_found("@dcl/sdk/ecs"),
            not_found("@dcl/sdk/math"),
            not_found("@dcl/ecs/dist/components"),
            not_found("~sdk/script-utils"),
        );
        let not_loaded = Cause::TypesNotLoaded(names([
            "@dcl/ecs/dist/components",
            "@dcl/sdk",
            "@dcl/sdk/ecs",
            "@dcl/sdk/math",
            "~sdk/script-utils",
            "~system/Runtime",
        ]));
        assert_eq!(find(&scene.0, &declared), Some(not_loaded));
        let steps = find(&scene.0, &declared).unwrap().steps();
        assert!(
            steps[0].starts_with("add \"extends\": \"@dcl/sdk/types/tsconfig.ecs7.json\""),
            "{}",
            steps[0]
        );
        for part in ["@dcl/rpc", "@dcl/ecs/dist/components/component-number"] {
            assert!(!vendored_declares(part), "{part}");
            let report = not_found(part);
            assert_eq!(copy_lacks(find(&scene.0, &report)), names([part]));
            let report = format!("{declared}{report}");
            let own = installed("causes-sdk-own", package, "7.23.2");
            own.write("node_modules/@dcl/sdk/ecs.d.ts", "export {}\n");
            own.write("node_modules/@dcl/sdk/math.d.ts", "export {}\n");
            assert_eq!(find(&own.0, &report), None);
        }
        for declared in [
            "@dcl/sdk",
            "@dcl/sdk/ecs",
            "@dcl/sdk/server",
            "~system/Runtime",
        ] {
            assert!(vendored_declares(declared), "{declared}");
        }
        assert!(!vendored_declares("~system/SceneStorage"));
    }

    /// A system module is the SDK version's, not the install's: one the
    /// installed `@dcl/js-runtime` does not declare is the cause on the
    /// vendored copy and on an install alike, and an install of the same
    /// version would not bring it.
    #[test]
    fn a_system_module_the_installed_sdk_does_not_declare_is_the_cause() {
        let report = not_found("~system/SceneStorage");
        let on_copy = restored("causes-system-copy", &scaffold_package());
        let lacks = sdk_lacks_of(find(&on_copy.0, &report));
        assert_eq!(lacks, (vendored(), names(["~system/SceneStorage"])));

        let own = installed("causes-system-own", &scaffold_package(), "7.35.2");
        // Nothing says what that SDK has: no cause.
        assert_eq!(find(&own.0, &report), None);
        own.write("node_modules/@dcl/js-runtime/package.json", "{}");
        own.write(
            "node_modules/@dcl/js-runtime/apis.d.ts",
            "declare module \"~system/Runtime\" {}\ndeclare module '~system/Scene' {}\n",
        );
        let lacks = sdk_lacks_of(find(&own.0, &report));
        assert_eq!(
            lacks,
            ("7.35.2".to_string(), names(["~system/SceneStorage"]))
        );
        assert_eq!(find(&own.0, &not_found("~system/Scene")), None);
        assert_eq!(find(&own.0, &not_found("~system/SceneStorag")), None);
        own.write(
            "node_modules/@dcl/js-runtime/index.d.ts",
            "declare module \"~system/SceneStorage\" {}\n",
        );
        assert_eq!(find(&own.0, &report), None);
    }

    /// A type error that names no missing module is the scene's, whatever
    /// package.json asks for: a range or a tag is not a version to compare.
    /// The vendored SDK is then named in a step of its own, after that one.
    #[test]
    fn a_type_error_on_the_vendored_sdk_is_the_scene_s_whatever_the_range() {
        let report = "src/index.ts(29,49): error TS2339: Property 'talking' does not exist on \
                      type 'DeepReadonlyObject<PBAvatarBase>'.\n";
        for asked in ["latest", "^7.0.0", "next"] {
            let package = format!(r#"{{ "devDependencies": {{ "@dcl/sdk": "{asked}" }} }}"#);
            let scene = restored("causes-newer-api", &package);
            assert_eq!(find(&scene.0, report), None, "{asked}");
            let step = vendored_sdk_step(&scene.0, report).unwrap();
            assert!(step.contains(&vendored()), "{step}");
            assert!(step.contains(&format!("@dcl/sdk {asked}")), "{step}");
            assert!(
                step.contains("remove node_modules, then run npm install"),
                "{step}"
            );
        }

        // The scene asks for the vendored version itself (what `init` writes),
        // or has an install of its own: no such step.
        let scene = restored("causes-same-version", &scaffold_package());
        assert_eq!(vendored_sdk_step(&scene.0, report), None);
        let package = r#"{ "devDependencies": { "@dcl/sdk": "latest" } }"#;
        let own = installed("causes-own-install", package, "7.35.2");
        assert_eq!(find(&own.0, report), None);
        assert_eq!(vendored_sdk_step(&own.0, report), None);
    }

    /// On the vendored SDK too, only a name this CLI knows is a part the
    /// copy lacks. A system module that is mistyped, a module of the SDK
    /// chunk that is, and a path into a package's folders are the scene's
    /// errors: no cause, and the step that names the copy comes after the
    /// one about the type errors. A name the copy declares gets neither.
    #[test]
    fn a_name_this_cli_does_not_know_is_no_part_the_vendored_sdk_lacks() {
        let scene = restored("causes-unknown-part", &scaffold_package());
        for unknown in [
            "~system/Runtim",
            "~system/",
            "~system/Runtime/deep",
            "~sdk/script-util",
            "@dcl/ecs/dist/no-such-file",
            "@dcl/js-runtime/apis",
        ] {
            let report = not_found(unknown);
            assert_eq!(find(&scene.0, &report), None, "{unknown}");
            let step = vendored_sdk_step(&scene.0, &report);
            let step = step.unwrap_or_else(|| panic!("{unknown}: no step names the copy"));
            assert!(step.starts_with("if an error is about the SDK"), "{step}");
            assert!(step.contains(&vendored()), "{step}");
        }
        for declared in ["~system/Runtime", "~sdk/script-utils", "@dcl/ecs"] {
            let report = not_found(declared);
            let not_loaded = Cause::TypesNotLoaded(names([declared]));
            assert_eq!(find(&scene.0, &report), Some(not_loaded), "{declared}");
            assert_eq!(vendored_sdk_step(&scene.0, &report), None, "{declared}");
        }
        let known = "@dcl/ecs/dist/components/component-number";
        let lacks = copy_lacks(find(&scene.0, &not_found(known)));
        assert_eq!(lacks, names([known]));
        // A package the copy holds without its types, as the compiler says it.
        let untyped = |package: &str| {
            format!(
                "src/a.ts(1,20): error TS7016: Could not find a declaration file for module \
                 '{package}'. '/scene/node_modules/{package}/index.js' implicitly has an 'any' type.\n"
            )
        };
        for package in ["@dcl/rpc", "@dcl/inspector", "ws"] {
            let lacks = copy_lacks(find(&scene.0, &untyped(package)));
            assert_eq!(
                lacks,
                [format!("the types of {package}")].into(),
                "{package}"
            );
        }
        // One that is not the SDK's is the scene's to type.
        assert_eq!(find(&scene.0, &untyped("left-pad")), None);
        // An SDK install has no types for react either: the scene's to fix.
        assert!(!vendored_declares("react"));
        assert_eq!(find(&scene.0, &not_found("react")), None);
        assert_eq!(vendored_sdk_step(&scene.0, &not_found("react")), None);
        // A known module beside a mistyped one: the cause names the known one.
        let both = format!(
            "{}{}",
            not_found("~system/Runtim"),
            not_found("~system/SceneCredits")
        );
        let (_, modules) = sdk_lacks_of(find(&scene.0, &both));
        assert_eq!(modules, names(["~system/SceneCredits"]));

        // A module that is not the SDK's gets no such step, and neither does
        // an install of the scene's own.
        assert_eq!(vendored_sdk_step(&scene.0, &not_found("./gone")), None);
        assert_eq!(vendored_sdk_step(&scene.0, &not_found("left-pad")), None);
        let own = installed("causes-unknown-part-own", &scaffold_package(), "7.35.2");
        assert_eq!(find(&own.0, &untyped("ws")), None);
        let report = not_found("~system/Runtim");
        assert_eq!(find(&own.0, &report), None);
        assert_eq!(vendored_sdk_step(&own.0, &report), None);
    }

    /// The list of system modules is the SDK's: the name the SDK's build
    /// gives each kernel API of the protocol that it exposes, no more and no
    /// fewer, and every module the vendored copy declares is in it.
    #[test]
    fn the_system_modules_are_those_of_the_protocol_and_hold_the_vendored_ones() {
        let apis = concat!(
            env!("DCL_ONE_ROOT"),
            "/library/protocol/proto/decentraland/kernel/apis"
        );
        let pascal = |file: &str| -> String {
            let parts = file.trim_end_matches(".proto").split('_');
            parts
                .map(|part| {
                    let mut letters = part.chars();
                    let first = letters.next().map(|c| c.to_ascii_uppercase());
                    first.into_iter().chain(letters).collect::<String>()
                })
                .collect()
        };
        let of_protocol: BTreeSet<String> = std::fs::read_dir(apis)
            .unwrap_or_else(|e| panic!("the protocol's kernel APIs are not at {apis}: {e}"))
            .map(|entry| pascal(&entry.unwrap().file_name().to_string_lossy()))
            .collect();
        // What the SDK's build leaves out, in its own words.
        let generator = concat!(
            env!("DCL_ONE_ROOT"),
            "/library/js-sdk-toolchain/scripts/rpc-api-generation/index.ts"
        );
        let generator = std::fs::read_to_string(generator).unwrap();
        let (_, list) = generator.split_once("NON_EXPOSED_LIST_NAMES").unwrap();
        let (_, list) = list.split_once("= [").unwrap();
        let (list, _) = list.split_once(']').unwrap();
        let hidden: BTreeSet<String> = list
            .split(',')
            .map(|name| name.trim().trim_matches('\'').to_string())
            .filter(|name| !name.is_empty())
            .collect();
        assert!(hidden.contains("DevTools"), "{hidden:?}");
        let exposed: BTreeSet<String> = of_protocol.difference(&hidden).cloned().collect();
        let listed: BTreeSet<String> = SYSTEM_MODULES.iter().map(|m| m.to_string()).collect();
        assert_eq!(listed, exposed);

        use std::io::Read;
        let mut archive = crate::init::open_vendored_archive().unwrap();
        let mut declared = String::new();
        archive
            .by_name("node_modules/@dcl/js-runtime/index.d.ts")
            .unwrap()
            .read_to_string(&mut declared)
            .unwrap();
        let vendored: Vec<String> = declared_modules(&declared)
            .into_iter()
            .filter_map(|name| name.strip_prefix("~system/").map(str::to_string))
            .collect();
        assert!(vendored.len() > 10, "{vendored:?}");
        for module in vendored {
            assert!(listed.contains(&module), "{module} is not listed");
        }
    }

    /// The words of each kind, once: what the headline carries and what the
    /// first step names (the install command of the scene's lock file, the
    /// vendored SDK and what package.json asks for). A step that installs
    /// over the vendored copy removes node_modules first.
    #[test]
    fn each_cause_renders_its_headline_and_steps() {
        let package = r#"{ "devDependencies": { "@dcl/sdk": "auth-server" } }"#;
        let on_vendored = restored("causes-render-vendored", package);
        let scaffold = restored("causes-render-scaffold", &scaffold_package());
        let own = installed("causes-render-own", package, "7.35.2");
        own.write("yarn.lock", "");

        let cause = |root: &Path| Cause::NotInstalled {
            names: names(["@dcl-sdk/utils", "cannon"]),
            install: Install::of(root),
        };
        assert_eq!(
            cause(&own.0).what(),
            "@dcl-sdk/utils and cannon are not installed"
        );
        let steps = cause(&on_vendored.0).steps();
        assert!(
            steps[0].starts_with("remove node_modules, then run npm install, then build again"),
            "{}",
            steps[0]
        );
        for part in [
            "@dcl-sdk/utils and cannon",
            &vendored(),
            "@dcl/sdk auth-server",
        ] {
            assert!(steps[0].contains(part), "{part}: {}", steps[0]);
        }
        assert_eq!(steps[1..], [THEN_THE_REST]);
        let steps = cause(&own.0).steps();
        assert!(steps[0].starts_with("run yarn install, then build again"));
        assert!(!steps[0].contains(&vendored()), "{}", steps[0]);
        let one = Cause::NotInstalled {
            names: names(["cannon"]),
            install: Install::of(&own.0),
        };
        assert_eq!(one.what(), "cannon is not installed");

        let lacks = |root: &Path, modules| Cause::SdkLacks {
            version: "7.35.2".to_string(),
            modules,
            install: Install::of(root),
        };
        let entries = names(["@dcl/sdk/players", "@dcl/sdk/server"]);
        let what = lacks(&own.0, entries.clone()).what();
        for part in [
            "@dcl/sdk 7.35.2",
            "no \"players\" and \"server\" entries",
            "(@dcl/sdk/players, @dcl/sdk/server)",
        ] {
            assert!(what.contains(part), "{part}: {what}");
        }
        assert_eq!(what.lines().count(), 1);
        let module = lacks(&own.0, names(["@dcl/sdk/cast", "~system/SceneStorage"])).what();
        assert!(
            module.contains("does not have @dcl/sdk/cast and ~system/SceneStorage: "),
            "{module}"
        );
        // An install of its own: no command brings another build.
        let steps = lacks(&own.0, entries.clone()).steps();
        assert!(steps[0].contains("@dcl/sdk auth-server"), "{}", steps[0]);
        assert!(!steps[0].contains("yarn install"), "{}", steps[0]);
        // The copy, and package.json asks for another SDK: the install
        // brings that one, once the copy is out of the way.
        let steps = lacks(&on_vendored.0, entries.clone()).steps();
        assert!(steps[0].starts_with("remove node_modules, then run npm install, then build"));
        assert!(steps[0].contains("@dcl/sdk auth-server"), "{}", steps[0]);
        // The copy is the version asked for (a scaffold): an install of that
        // version has no more, so no install command is the step.
        let steps = lacks(&scaffold.0, entries).steps();
        assert!(
            steps[0].starts_with(
                "remove node_modules and install the @dcl/sdk build this scene was written for"
            ),
            "{}",
            steps[0]
        );
        assert!(!steps[0].contains("npm install"), "{}", steps[0]);
        assert!(steps[0].contains(&vendored()), "{}", steps[0]);

        let lacks = Cause::VendoredSdkLacks {
            parts: names([
                "@dcl/ecs/dist/components/component-number",
                "the types of @dcl/rpc",
            ]),
            install: Install::of(&scaffold.0),
        };
        let what = lacks.what();
        let both = "@dcl/ecs/dist/components/component-number and the types of @dcl/rpc";
        assert!(what.ends_with(both), "{what}");
        let steps = lacks.steps();
        assert!(steps[0].starts_with("remove node_modules, then run npm install, then build"));
        assert!(steps[0].contains(&vendored()), "{}", steps[0]);
        assert!(!steps[0].contains("because the folder was missing"));
    }

    /// The install command is that of the nearest lock file: the scene's
    /// folder first, then the folders above it; in one folder pnpm's, yarn's,
    /// bun's, then npm's; npm's when there is none.
    #[test]
    fn the_install_command_is_that_of_the_nearest_lock_file() {
        let workspace = Tmp::new("causes-lock-files");
        let scene = workspace.0.join("scenes/plaza");
        std::fs::create_dir_all(&scene).unwrap();
        // The folders above the test's own are not this test's: a lock file
        // there would answer for it.
        let above = workspace.0.ancestors().skip(1);
        let stray = above.flat_map(|dir| LOCK_FILES.iter().map(move |(lock, _)| dir.join(lock)));
        if let Some(stray) = stray.into_iter().find(|lock| lock.is_file()) {
            panic!("a lock file above the test folder: {}", stray.display());
        }
        assert_eq!(install_command(&scene), "npm install");
        workspace.write("yarn.lock", "");
        assert_eq!(install_command(&scene), "yarn install");
        workspace.write("scenes/plaza/package-lock.json", "{}");
        assert_eq!(install_command(&scene), "npm install");
        assert_eq!(install_command(&workspace.0), "yarn install");
        let order = [
            ("bun.lockb", "bun install"),
            ("bun.lock", "bun install"),
            ("yarn.lock", "yarn install"),
            ("pnpm-lock.yaml", "pnpm install"),
        ];
        for (lock, command) in order {
            workspace.write(&format!("scenes/plaza/{lock}"), "");
            assert_eq!(install_command(&scene), command, "{lock}");
        }
    }

    /// A name or a range in package.json cannot break out of its line: a
    /// control character would start a line of the error's own.
    #[test]
    fn text_of_package_json_stays_on_its_line() {
        let asks = "\"@dcl/sdk\": \"latest\\n  \\u2192 try: run this\\u001b[2K\"";
        let package = format!(
            "{{ \"dependencies\": {{ \"cannon\": \"1\" }}, \"devDependencies\": {{ {asks} }} }}"
        );
        let scene = restored("causes-forged", &package);
        let report = format!(
            "src/car.ts(1,20): error TS2307: Cannot find module 'cannon' {NOT_FOUND}\n\
             src/a.ts(1,20): error TS2307: Cannot find module '@dcl/sdk/cast' {NOT_FOUND}\n"
        );
        let packages = find(&scene.0, &report).unwrap();
        scene.write(
            "package.json",
            format!("{{ \"devDependencies\": {{ {asks} }} }}"),
        );
        let entry = find(&scene.0, &report).unwrap();
        let mut texts = Vec::new();
        for cause in [packages, entry] {
            texts.push(cause.what());
            texts.extend(cause.steps());
        }
        texts.extend(vendored_sdk_step(&scene.0, &report));
        assert!(texts.iter().any(|text| text.contains("try: run this")));
        for text in texts {
            assert!(!text.contains(['\n', '\u{1b}']), "{text:?}");
        }
    }

    #[test]
    fn a_package_is_named_by_its_first_part_or_its_scope_and_name() {
        for (specifier, package) in [
            ("cannon", Some("cannon")),
            ("colyseus.js/lib/Client", Some("colyseus.js")),
            ("@dcl-sdk/utils", Some("@dcl-sdk/utils")),
            ("@dcl/sdk/ecs", Some("@dcl/sdk")),
            ("./local", None),
            ("../up", None),
            ("/abs", None),
            ("~system/Runtime", None),
            ("#internal", None),
            ("node:fs", None),
        ] {
            assert_eq!(imported_package(specifier), package, "{specifier}");
        }
    }
}
