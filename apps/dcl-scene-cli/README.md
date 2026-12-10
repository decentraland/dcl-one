# dcl-scene-cli

One Rust binary that scaffolds, builds, previews and publishes Decentraland SDK7 scenes, replacing
`@dcl/sdk-commands` 7.27.0 ([js-sdk-toolchain](https://github.com/decentraland/js-sdk-toolchain)) with
the same commands and flags. rolldown, the TypeScript toolchain, abgen and `livekit-server` are in the
binary; nothing to `npm install`. The vendored runtime pins `@dcl/sdk` 7.29.1-34986384248.commit-bb45080
(src/vendor/README.md).

The Windows executable carries the C runtime in itself, so it starts on a Windows that has no Visual
C++ runtime installed. The flag is in the repository's root `.cargo/config.toml`
(`-C target-feature=+crt-static` for the Microsoft toolchain). An exported `RUSTFLAGS` replaces that
file's flags: a build for Windows without the flag prints a warning that names it and stops when it
links the executable or the tests of its source (`cargo build`, `cargo run`, `cargo test`);
`cargo check` and `cargo clippy` link nothing and go on. The `dcl-scene-cli / Windows` workflow
builds the executable for each pull request that changes what it is built from, and reads its
import table: a library outside the list of those every Windows has fails the job.

## Start a scene

```
dcl-scene-cli init [--dir D] [--project scene|smart-wearable|px-template|library] [-y|--yes]
                   [--skip-install] [--node-modules-only [--missing-only [--dry-run]]]
dcl-scene-cli init [--dir D] --template ZIP_URL_OR_PATH | --github-repo https://github.com/O/R[/tree/B/PATH]
dcl-scene-cli get-context-files [--dir D] [--offline]
```

`init` writes embedded templates and `node_modules` offline (`--skip-install` leaves them out).
The `package.json` of a new project lists `@dcl/sdk` and `@dcl/js-runtime` and no `typescript`:
the CLI checks a scene with the compiler it embeds ([Build it](#build-it)).
`smart-wearable` ships a placeholder `model.glb` and `thumbnail.png` beside `wearable.json`, so it
builds, packs and deploys before the real assets land; `px-template` is a scene manifest flagged
`isPortableExperience`; `library` is an SDK library that
exports `initLibrary(engine)` and previews as a scene (`npm run build:lib` = `build --single
src/index.ts --emitDeclaration`). `--template` unpacks a zip with one top-level folder (a GitHub
branch archive, say); `--github-repo` fetches the branch archive (`main`, else `master`, or the
`/tree/<branch>` named) and keeps the `/tree/<branch>/<path>` folder alone. A download from an
`https://` URL follows no redirect to `http://`, ends after 30 s of silence, and is refused past
256 MB or when it unpacks to more than 1 GB; a plain `http://` URL is fetched with a warning. Either
way the vendored `node_modules` is installed, and dependencies it lacks are named. A `node_modules`
folder at the top of a template is never unpacked, so a template supplies no package. The `/inspector/*` UI needs
`npm install --save-dev @dcl/inspector` or `DCL_ONE_INSPECTOR_DIR`. `get-context-files` writes the
`migrate-smart-items-to-code` skill and downloads `ai-sdk-context` into `dclcontext/`.

`init --node-modules-only` writes no project file. It installs the vendored `node_modules` into an
existing project. An install writes the SHA-256 of the vendored archive to
`node_modules/.dcl-one-archive`; the record is empty while the install runs. When `node_modules`
is there, the record decides what the command does:

- No record: another tool (npm, pnpm) installed the folder. The command changes nothing and prints
  that the folder is kept. One case is different: the installed `@dcl/inspector` has a version that
  ends with `-dcl-one-sdk-shim`. That is the vendored stand-in, which only this CLI installs, so a
  CLI that wrote no record installed the folder. The command then replaces the twelve vendored
  packages.
- The record names the archive of this CLI and the installed `@dcl/sdk` has the vendored version:
  the command does nothing.
- Each other record, or another `@dcl/sdk` with a record: the command replaces the twelve vendored
  packages with the vendored versions, whatever is there.

The twelve packages are `@dcl/ecs`, `@dcl/inspector`, `@dcl/js-runtime`, `@dcl/rpc`, `@dcl/sdk`,
`@protobufjs/utf8`, `long`, `mitt`, `protobufjs`, `typescript`, `ws` and the
`@typescript/typescript-<os>-<arch>` of the platform this CLI was built for, which has the native
compiler that `typescript` 7 starts. The line that the command prints names them. Each other entry of `node_modules` stays. The vendored `@dcl/inspector` has no
editor UI and the vendored `protobufjs` is a minimal build. Thus, if a package manager wrote the
full packages into a folder that has a record, install them again after a replacement. A package
that is a link is replaced, the link itself. A `@<scope>` folder that is a link stops the command
with exit code 1 before it writes a file, and the error names the link. So does a `node_modules`
or a `node_modules/.dcl-one-archive` that is a link: the command does not write the record through
a link. With `--json` the command
gives the document of `--missing-only` ([Reference](#reference)): `installed` has the packages it
wrote and `kept` is `[]`.

`init --node-modules-only --missing-only` installs only the vendored packages that `node_modules`
does not have, for a scene that has its own `@dcl/sdk`:

- A package is `node_modules/<name>` or `node_modules/@<scope>/<name>`. It is there when its
  `package.json` can be read and gives a `version` text. A package that is there stays as it is,
  whatever its version and its other content: the command writes nothing into it.
- An entry that is not such a package (an empty folder, a folder with no `package.json` or with
  one that gives no `version`, a file) is not kept. The command prints one line on stderr,
  `warning: node_modules/<name> is not a package (…); the vendored package replaces it`, and
  installs the package in its place as it installs an absent package. The entry is removed.
- The command does not replace a link and does not write through one. A link that does not lead
  to such a package, and a `@<scope>` folder that is a link above a package to install, stop the
  command with exit code 1 before it writes a file. The error names the link. A link that leads
  to a package is a package that is there.
- Each added package is complete when it comes into `node_modules`. A run that stops leaves no
  part of a package, and the next run adds the packages that are still absent. The command
  prepares the packages in `node_modules/.dcl-one-missing` and removes that folder at its end. A
  run also removes the folder that a stopped run left, with or without a package to install.
- For each kept package whose `package.json` version is not the vendored version, the command
  prints one line on stderr:
  `warning: node_modules keeps @dcl/sdk 7.0.0; the vendored SDK has @dcl/sdk <version>`.
- The command does not write, change or remove `node_modules/.dcl-one-archive`. Thus a build does
  not change the folder later.
- An empty `node_modules/.dcl-one-archive` shows an install of the vendored packages that
  stopped: a vendored package in the folder can lack files. The command then keeps no vendored
  package: it installs each one again, a package of another version included. It prints one
  warning on stderr and gives `stoppedExtraction: true` in the document. The record stays empty,
  so the next build or `init --node-modules-only` does the full install.
- A second run installs nothing. With `--json` the command gives the result as a document
  ([Reference](#reference)).
- With `--dry-run` the command reads the same and writes nothing: no package, no folder. The
  warnings, the errors, the exit code and the lists of the document are those of the run that
  writes.

A parent program gets "which SDK packages are outdated" and "update them" from these two commands,
with no npm:

1. `init --node-modules-only --missing-only --dry-run --json` changes no file. Each package of
   `kept` whose `version` is not its `archiveVersion` has another version than the one this CLI
   installs. The command compares the two texts and no more: the version in `node_modules` can
   be older or newer.
2. `init --node-modules-only` replaces the twelve vendored packages, each with the version of
   this CLI, and keeps all other packages. A second run of step 1 then gives `version` equal to
   `archiveVersion` for each. This step obeys the rules of the record above. A folder with no
   record gets the replacement only when its `@dcl/inspector` is the vendored stand-in, which a
   `--missing-only` run installs when the package is absent. The command keeps a folder with no
   record and another `@dcl/inspector`, or none: `installed` is then `[]`. To get the vendored
   packages there, remove `node_modules` first.

The CLI installs only the versions that it carries, all its packages together. It does not ask a
registry for a later version and it does not install one package alone: a later SDK comes with a
later `dcl-scene-cli`.

## Build it

```
dcl-scene-cli build [--dir D] [-p|--production] [-w|--watch] [--ignoreComposite]
                    [--customEntryPoint] [--skip-install] [--skip-type-check] [--built-in]
                    [--single GLOB] [--emitDeclaration] [--no-tsconfig-edit]
```

`--single GLOB` bundles each matching `.ts`/`.tsx` under the project to a sibling `.js` instead of the
scene, after one type check; the SDK stays a `require`, as in the scene chunk, so a consuming scene
bundles one SDK. Two matches that would write one `.js` (`a.ts` and `a.tsx`) are refused.
`--emitDeclaration` has the type check also write `.d.ts` files
(`--emitDeclarationOnly`, into tsconfig's `declarationDir` or `outDir`; set `rootDir` beside
them); with `--watch`, `--skip-type-check` or a custom `scripts.build` it writes none and
says so. `--watch` applies the `--ignoreComposite` and `--customEntryPoint` of an SDK `scripts.build`,
as `start` does. The check always runs the TypeScript this CLI embeds: 7.0.2, the native compiler.
`typescript-release.lock` pins it, and `build.rs` embeds `typescript` and the one platform package
of the build target (a shared download cache, or `TYPESCRIPT_EMBED_CACHE`). A check unpacks the
platform package once per user into that user's cache directory and starts its native `tsc` from
there, without node, never from the scene's `node_modules`: `dcl-scene-cli/typescript/<version>-<hash>/`
below `$XDG_CACHE_HOME` (`~/.cache` on Linux and `~/Library/Caches` on macOS when it is not set), or
below `%LOCALAPPDATA%` on Windows. The directories are made owner-only. Each file is checked
against the SHA-256 the build recorded before the compiler runs, and written again when it differs;
a tree that passed is not hashed again until a file of it changes. A directory there that belongs to
another user, can be written by others or is a link is not used, and neither is a cache directory
that cannot be made or written, as in a container with no writable home. The cache directory
itself has to be yours or root's, and not writable by your group or by others unless it is sticky
as `/tmp` is: in one that others can write, another user could move the folder aside and put theirs
in its place. In each of these cases the compiler is unpacked into a temporary folder that the run
makes for itself, owner-only, through the same checks, and removes when it ends. One line names the
directory that was refused; remove it, take the write permission away (`chmod go-w`), or set
`XDG_CACHE_HOME`, to unpack once again. The folder is a cache, safe to delete, and an older
version's folder is not removed. Two runs may unpack one folder at once: each file is written
whole under a name of its own and renamed into place, and neither run waits for the other. A run
that writes there removes the staging files a killed run left, once they are an hour old.

`start` unpacks abgen and `livekit-server` the same way, with the same checks, when it first runs
them: `dcl-scene-cli/abgen/<version>-<hash>/` and `dcl-scene-cli/livekit/<version>-<hash>/` in the
cache directory, or the run's temporary folder when that directory cannot be used, with one line
for each tool. Neither is run from a path in the shared temp folder that another user could have
made first. A cache directory the system does not start programs from (a home mounted `noexec`)
also ends in the temporary folder: the compiler, abgen or `livekit-server` is unpacked there and
started once more, with one line for each. Just before one of the three is started, the folders
from the cache directory down to it and its own file are looked at again: a preview builds the
scene between the unpack and the start, and a path that others can write by then is not started.
The `abgen` or `livekit-server` on `PATH` runs only in a build that embeds none, or when the
temporary folder cannot be made either: without one the preview serves the scene's models as they
are, or keeps comms on the built-in ws-room, and one line says which, with the cause.

However a command ends (its work done, an error, Ctrl-C), it first stops the programs it started,
the compiler of a type check under way included, and then removes the temporary folder, once no
unpack is still writing there; nothing is started or unpacked after that. On Windows a stopped
program is ended alone: one that had started helper processes would leave them.

`init` installs the same `typescript` in the scene's `node_modules` for
editors, and the project's `package.json` does not list it: after a package manager's install,
the `typescript` in `node_modules` is the one the project's dependencies ask for, if any. A scene
that wants a version of its own for its editor adds `typescript` to its `devDependencies`. A binary built for a target the lock does not pin has no compiler:
its check fails before anything runs and says so. A `package.json`
that pins another TypeScript, or a `node_modules` that holds one, is not an error: the CLI leaves
both as they are and does not run that compiler. TypeScript 7 rejects `baseUrl`, a `paths` target
that does not start with `./`, `moduleResolution: node`, `downlevelIteration`,
`suppressExcessPropertyErrors` and other old tsconfig settings, and turns `strict` on when no file
sets it.

#### The scene's tsconfig.json is corrected

A scene that built before keeps building, with nothing for its creator to do. `build`,
`build --watch`, `start` and each of its rebuilds, `deploy`, `pack`, `code-to-composite` and
`export-static` (when it builds) do two things before the bundler and the type check run.

**The scene's own `tsconfig.json` is edited** for what it sets itself, because the creator's editor
reads it: `baseUrl`, `downlevelIteration` and `suppressExcessPropertyErrors` are deleted; each
`paths` target is written the way `baseUrl` resolved it (`"baseUrl": "./src"` with `"lib/*"` gives
`"./src/lib/*"`); where `baseUrl` goes, `"*": ["<its folder>/*"]` is always written to `paths`, so
a name it resolved keeps resolving; `moduleResolution` `node` becomes `bundler` beside an ES
`module`. The rest of the file stays byte for byte, a second run writes nothing, and only that one
file is ever written: never a file it extends, a file under `node_modules`, or a file outside the
scene's folder. The build says it in one line, the same line `sdk-commands` says:

```text
  → tsconfig.json: updated for TypeScript 7 (removed baseUrl; "lib/*" is now "./src/lib/*"; added "*": ["./src/*"] to paths)
```

`--verbose` adds one line for each edit, and says why a file that needs an edit was left: a
read-only file or folder, a file that is not the scene's own, or one saved while its edits were
worked out. Such a file does not stop the build, which goes on with the settings the edit would
give.

**What a file the scene extends sets costs the creator nothing**: no edit, no line of output, no
stopped build. Every published `@dcl/sdk` sets `moduleResolution: node`, `downlevelIteration` and
`suppressExcessPropertyErrors` in the `types/tsconfig.ecs7.json` that scenes extend. When the
chain, after the edits, still says something TypeScript 7 rejects or reads another way, or has a
file with white space or a control character that the compiler reads and the bundler does not, a
name given twice in one object or a `//` comment that a carriage return ends, the
compiler and the bundler read `.dcl-cache/tsconfig.json`: every setting of the chain in one file,
without those, written by the CLI in a folder of the scene that ignores itself. An error of a
setting is reported at the scene's file all the same (`tsconfig.json: error TS5108: …`), since that
is where the creator changes it.

**`--no-tsconfig-edit` leaves the file as it is.** With it no command writes the scene's
`tsconfig.json` or says a line of it; the compiler and the bundler get its settings as TypeScript 7
takes them, so the build ends as it does on the edited file. `DCL_NO_TSCONFIG_EDIT=1` in the
environment does the same, for this CLI and for `sdk-commands`; a `scripts.build` is started with
it set to `1` or `0`, so a tool the script runs does as the run does.

A setting outside these (`target: es5`, `outFile`, an option TypeScript 7 does not know) still
fails the check: each step of the error names the tsconfig that sets the option, the option and the
edit, and no step asks for a file under `node_modules` to be edited. A build that a custom
`scripts.build` runs is not corrected: the script runs its own check.

The exact rules (which settings, which order, the bytes an edit leaves, the files `extends` names,
what is left to the compiler) are the shared cases of
[`library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7`](../../library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/README.md),
which this CLI (`tests/tsconfig_fixtures.rs`) and `sdk-commands` both run: a rule added to one tool
is added to the other, with a case.

### Custom build scripts

A `package.json` `scripts.build` is run by `build`, `start`, `deploy` and `pack`: once, from the scene
root, via `sh -c` (Windows `cmd.exe /d /s /c`) with `node_modules/.bin` on `PATH`; no npm hooks,
install or SDK fallback. A script that is the SDK build itself (`sdk-commands build` or
`dcl-scene-cli build`, flags included, with or without `npx`/`pnpm exec` in front) never spawns: it
runs as the built-in pipeline, in production mode under `deploy`. Any other script must terminate,
exit zero and leave a nonempty bundle at `scene.json.main`. `DCL_SCENE_CLI_PRODUCTION` is `1` for deploy, `0` for preview;
`DCL_SCENE_CLI_MAIN` names the bundle. Keep output in its own directory (normally `bin/`) and
serialize build and deploy of one scene. `build --built-in` forces the SDK pipeline (also from inside
a script); `--skip-build` skips the initial run.

A scene with no `node_modules` folder (a fresh clone) gets the vendored SDK restored before the
built-in pipeline runs; `--verbose` prints a line saying so. When `package.json` asks for another
`@dcl/sdk` than the vendored one, that build says so in one line, with or without `--verbose`: what
it builds is built with the vendored SDK. `--skip-install` turns the restore off. An existing
`node_modules` is never touched, except one whose install of the vendored SDK stopped half way (an empty
`node_modules/.dcl-one-archive`): the build then replaces the twelve vendored packages, as
`init --node-modules-only` does.

A scene builds with the `@dcl/sdk` it has installed, an older one too: the SDK chunk asks only for
the modules that SDK holds (7.1 has no `players`, `network` or `platform`, and nothing before 7.24
has `text-codec`). `@dcl/asset-packs` joins the chunk when the SDK has every `@dcl/sdk/*` module
the installed asset-packs imports (2.15 imports `ecs` and `math`; 2.17 and later also `platform`
and `text-codec`), and is then the one copy in the build: the scene's own imports of it reach the
chunk's. Beside an SDK that lacks one of those modules the chunk is built without asset-packs: a
scene that does not use it builds, and a scene that does (an editor scene, a scene with composite
scripts, or one whose code imports it) stops with the module and both versions named.

A type exported again by name, without `type` (`export { Shape } from './shapes'`, or an import
followed by `export { Shape }`), builds: the bundler exports the name as undefined, which is what a
type is at run time, and `--verbose` names each name and its module in one line. This is the rule
of esbuild, which `sdk-commands` bundles with: the file that asks for the name is TypeScript and
exports it again, or it asks a module that exports it again in that way. Any other name that a
module does not export stops the build with `[MISSING_EXPORT]`, with or without the type check: a
name that is imported and used is a value, whatever a `// @ts-ignore` or a `.d.ts` beside a `.js`
file told the compiler. A value exported again from a module that does not have it passes as a
type does and is a type error (TS2305); a build with `--skip-type-check` therefore prints the line
in every mode, on stderr under `--json`, since nothing else reports such a name. When the build
stops for another reason, that reason is the error it prints, without the exported-again names. A
scene with such names is bundled twice on each build, once to find them and once to export them.

A type check that fails for what is installed, and not for the scene's code, says so after the
count of errors, and its first step stands in place of "fix the type errors above". The first of
these that applies is the cause:

- `…: <packages> are not installed`: `package.json` lists them (`dependencies`,
  `devDependencies`; the optional and peer sections are not read) and `node_modules` has no
  folder for them. `@types/<name>` counts for the name it types. The step names the install
  command of the nearest lock file, in the scene's folder or above it (`pnpm-lock.yaml`,
  `yarn.lock`, `bun.lock`, `package-lock.json`; `npm install` without one).
- `…: tsconfig.json does not load the types of the @dcl/sdk in node_modules, which declare
  <modules>`, when `node_modules` holds the vendored SDK and the compiler did not find a module
  that copy declares. The step is to extend `@dcl/sdk/types/tsconfig.ecs7.json`.
- `…: the installed @dcl/sdk <version> has no "cast" entry (@dcl/sdk/cast): this scene was
  written for an SDK build that has it, and builds only with that one`, for an entry or a system
  module (`~system/SceneCredits`) that some SDK build has and the installed one does not,
  whichever way the SDK was installed: the SDK the scene resolves, in its folder or above it, is
  read for its entries and for the modules its `@dcl/js-runtime` declares. `sdk-commands` says
  the same for an entry. A mistyped name (`@dcl/sdk/maths`, `~system/Runtim`) or a path into the
  SDK's folders is an error of the scene.
- `…: the @dcl/sdk in node_modules does not have <modules>`, when `node_modules` holds the
  vendored SDK, a reduced copy, and the scene imports a part of an SDK install that the copy
  does not declare and the CLI knows by name (`@dcl/ecs/dist/components/component-number`), or
  one of the SDK's packages, which the copy holds without its types (`the types of @dcl/rpc`).

A step that installs over the vendored SDK begins with "remove node_modules": npm keeps a folder
whose version is the one `package.json` asks for, and pnpm links its packages beside the copy's,
which leaves a tree that does not build. When `package.json` asks for the vendored version itself,
as a scene made by `init` does, an install of that version has the same entries and system
modules, so the step for a missing one is to install the SDK build the scene was written for.

Any other failure keeps "fix the type errors above" as its first step. A scene checked against the
vendored SDK gets one more step after it, which names that copy, when `package.json` asks for
another `@dcl/sdk` or when a module under the SDK's names, which the copy does not declare, was
not found.

The vendored SDK retains its pinned 7.29.1 runtime and local fixes. Its Skybox, Sun and
EnvironmentFog bindings (1223–1225) are generated from the monorepo protocol/SDK sources.
After generating the SDK components, `node apps/dcl-scene-cli/scripts/refresh-environment-sdk.mjs`
refreshes only those bindings and their prebuilt registry exports. It requires the Explorer HUD
esbuild dependency to be installed, and runs the `tsc` that `typescript-release.lock` pins (from the
build's download cache, fetched when it is not there). The refresh checks the pinned base files,
keeps unrelated ZIP entries byte-for-byte, and records source/output hashes inside
`@dcl/sdk/prebuilt/environment-bindings.json`. Run
`node --test apps/dcl-scene-cli/scripts/environment-sdk.test.mjs` for the embedded CJS and
prebuilt-registry wire contracts and strict declaration check; this development check requires
Node, Python 3, `tar` and the same pinned `tsc`. SDK CI runs it after installation.
`node apps/dcl-scene-cli/scripts/check-environment-sdk.mjs` compares the hashes the archive records
with the generated SDK sources on disk and with the archive's own entries, and names each one that
differs; SDK CI runs it after the SDK's build, so a change to what the bindings are made from fails
there until the refresh is committed, with the goldens: they hold the sha256 of the archive, so
`UPDATE_GOLDEN=1 cargo test -p dcl-scene-cli --test golden` follows the refresh
([docs/testing.md](docs/testing.md)). Of `index.gen.ts`, `global.gen.ts` and
`component-names.gen.ts`, which list every component, the record covers the declarations and
numbers of the three components only, so another component can be added, removed or retagged
without a refresh. The check does not cover the refresh scripts, the pinned compiler, esbuild or
the `protobufjs/minimal` the refresh bundles from the SDK's `node_modules`: a change to one of
those needs the refresh run by hand.
The normal scene build uses these bindings without npm.

The vendored SDK has no `@dcl/sdk/cast` module, so the vendored smart-item chunk holds the asset pack
from before its Admin Toolkit imported that module. Refresh both chunks with the `@dcl/sdk` release
that has the module. A scene that installs such an SDK gets the `@dcl/sdk/cast` key from its own build.

The prebuilt smart-item chunk (`@dcl/sdk/prebuilt/smart.js`) holds `@dcl/asset-packs` from
`apps/creator-hub/packages/asset-packs` and the script runtime of `@dcl/sdk-commands`. The hidden
`vendor-chunks` command builds it from an install tree that has both packages.

The build bundles each script of a smart item (an entry of `asset-packs::Script` in a composite)
into the scene chunk, and the scene starts it before `main()`. A scene with a script loads the
smart-item chunk. The build reads the JSON form of an entry: a script entry in binary form is not
started. With `--ignoreComposite` the build starts no script. With `--customEntryPoint` the build
reads no script of a composite: the entry starts its scripts itself, and the build installs the
smart-item chunk when the scene's code imports `~sdk/script-utils` or `@dcl/asset-packs`. Limit: with
`--customEntryPoint` the build does not write `.dcl-one/script-utils.js`. A `node_modules` without
the prebuilt chunks (an npm install) bundles the SDK chunk from source and reads that file, so there
a custom entry point needs the file of an earlier build without the flag.

The scene chunk is CommonJS. The bundler writes each `import()` of one argument as a promise of
`require()`, also a computed `import(expr)`, whose value goes to the loader's `require` at run time.
An `import()` with a second argument keeps its form, and the scene runtime has no module for it.

Differences from `@dcl/sdk-commands`: when a scene has smart-item scripts, the startup system runs
`_initializeScripts` even when the scene module exports no `main()`.

The built-in pipeline bundles to `bin/index.js`, type-checks beside the build with incremental tsc
(`.dcl-cache/`), and encodes `main.crdt` in Rust (`DCL_ONE_CRDT_VERIFY=1` compares with node).
Each check spawns tsc; under a watcher (`start`, `build --watch`) a newer save ends the check still
running.

### Code to composite

```
dcl-scene-cli code-to-composite [--dir D] [-y|--yes] [--no-tsconfig-edit]
```

Turns a code-driven scene into one the visual editor edits. The scene is built without its
composite and run once under node against a mock renderer; the entities its `main()` creates are
captured on an editor engine (react-ecs UI entities and components the editor does not know are
dropped). Referenced models, images, audio and video are copied under `assets/scene/Models/<name>/`,
`Images/`, `Audio/` and `Video/` and the component paths are rewritten. When two files have the same
name, the later one in path order gets its parent folders in front (`images/b/logo.png` to
`Images/b-logo.png`); two with the same content share one copy, and a file already there with other
content is kept. A destination that is a link, or is in a folder that links out of the scene, stops
the command. Unnamed entities get a `Name` from their GltfContainer, MeshRenderer, TextShape,
VideoPlayer, NftShape, LightSource, AudioSource or MeshCollider, and the result is written as
`assets/scene/main.composite` and `main.crdt`. Every `src/**/*.{ts,tsx,js,jsx}` is then commented
out line by line under upstream's marker (plus an `export {}` so it stays a module) and the scene is
rebuilt from the composite, which also writes `assets/scene/entity-names.ts`. An existing
`main.crdt` is part of the capture, so a converted scene round-trips. Only what the scene sends its
renderer is captured: `Name`, `Tags` and the sync components set in code do not cross that transport
(as upstream), which is why names are generated. The command asks for a confirmation on a terminal;
with no terminal, or under `--ci`, it stops unless `--yes` is given.

The scene's code runs with node's full privileges: it can read and write whatever your user can.
Convert a scene you did not write only if you would run its code. The run has no time limit: it
ends when `main()` and the first frame return, and a timer or a socket that the scene leaves open
does not keep the command. `--verbose` shows what the scene printed through `console`. If the
scene fails under node, `src/` is unchanged and files already copied to `assets/scene/` stay. The
command reads each file under `src/` before it changes one; if it cannot write a file, the files
that it changed get their content back. If the scene does not build from its composite, `src/` is
restored and the composite stays; a warning names each file that could not be restored. A
referenced file or glTF dependency that is not a file on disk is reported and its path left as it
is. A model whose glTF `images` or `buffers` is not a list of objects is copied alone: its
dependencies cannot be read. The run loads `@dcl/inspector` and `@dcl/ecs` from the scene's
`node_modules`; the vendored ones are enough.

## Preview it

```
dcl-scene-cli start [--dir D] [-p|--port N] [--skip-build] [--no-watch] [--lan] [-m|--mobile]
                    [--explorer-alpha] [--web] [--dclenv org|zone] [--realm URL] [--position X,Y]
                    [--hub] [-n|--open-deeplink-in-new-instance] [--landscape-terrain-enabled]
                    [--skip-auth-screen] [--multi-instance] [--no-tsconfig-edit]
                    [--data-layer] [--offline-comms]
                    [--no-livekit | --livekit-url WS_URL --livekit-api-key KEY
                     --livekit-api-secret SECRET|--livekit-api-secret-file F] [--livekit-room NAME]
                    [--no-asset-bundles] [--no-mcp] [--mcp-port N] [--error-source-lines-context N]
                    [--no-host] [--tunnel WSS_URL] [--public-url URL]
                    [--skip-install] [--[no-]optimize-textures] [--[no-]keep-source-textures]
                    [-- EXPLORER_PARAMS...]
```

Serves a local realm on 8000 and reloads the client on save. A port that another program listens
on, on `127.0.0.1` or on every interface, is taken: `start` moves to the next one up to 8019, and
`--port N` stops with an error. `http://127.0.0.1:8000` is the launch
page (deep-link knobs, web **Player** via `?where=web&player=<url>`). abgen, on 5175 or the next
free port, serves `{realm}/optimized-assets`. One that does not answer is said in one line,
`asset bundles off — …`, with the reason: that it stopped, with its exit status and the last
problem it reported; that it did not answer in time; that it panicked while starting; or that it
could not use the graphics adapter. The adapter is the reason only on abgen's own word (it
panicked while it tried a GPU, or a GPU was asked for and none is there): a machine without a GPU
runs abgen on the CPU, and `ABGEN_GPU_BACKEND=off` makes it not try one. The sidecar is stopped,
the preview runs without it, and `--verbose` shows its output. Scene errors print via the
client's MCP port (default 8123, range
1024-65535). `/content/contents/{hash}` resolves by path: a stale digest gets the current bytes.
`--data-layer` serves the Creator Hub protocol at `/data-layer` and `/inspector/`.
`/preview-wearables` lists the smart wearables this preview serves and `/preview-wearables/{id}`
answers one by its scene id or wearable id (empty `data` when none matches, as upstream), the
routes the wearable preview page polls.

The join block always prints the desktop deep link and the web URL; nothing launches unless asked.
`--lan` opens the preview to the network ([Addresses](#addresses) says what another machine then
reaches). `--mobile` does the same and prints a scan-to-join QR code for the mobile app.
`/mobile-preview` answers that link and its QR code as JSON whenever the preview is open to the
network, and `409` with the hint of the banner when it is not.
`--explorer-alpha` opens the deep link in the desktop Explorer and `--web` opens the hosted web
explorer in a browser (both off under `--ci` or `--no-client`, `--web` also under `--no-browser`).
`--dclenv zone` points the deep link's `dclenv` and the web explorer at decentraland.zone; `--realm`
names another realm in the desktop deep links; `--position X,Y` picks the parcel the join links land
on; `--hub`, `-n` and `--landscape-terrain-enabled` add the matching `=true` deep-link knobs. The
upstream flags `--local-scene`, `--debug`, `--no-debug`/`-d` and `--web3` are accepted and do
nothing (`local-scene=true` is already on every deep link).

`--skip-auth-screen` and `--multi-instance` select which of `skip-auth-screen=true` and
`multi-instance=true` the desktop deep link has. With neither flag the link ends with
`&multi-instance=true&skip-auth-screen=true`. With one flag, or the two, the link has only the
parameters of the given flags: `start --hub --skip-auth-screen` prints a link that ends with
`&hub=true&skip-auth-screen=true`, and `start --hub --multi-instance` one that ends with
`&hub=true&multi-instance=true`. There is no flag form for a link with neither parameter. The first
visit of the launch page checks the same parameters. The `desktop (2nd instance)` row of
`--verbose` has `multi-instance=true` in all cases.

### Addresses

The preview listens on `127.0.0.1` and answers this machine only: nothing on the network reaches
its port, and Windows has no firewall dialog to raise for the preview. The listener is IPv4:
`http://[::1]:8000` gets "connection refused". It answers a request that asks for it by a loopback
name (`127.0.0.1`, `localhost`) or by the address of `--public-url`, and refuses any other `Host`,
and a request with no `Host`, with `403`, on every route: a page that reaches the loopback address
under a name of its own (DNS rebinding) reads nothing. The launch page's **Phone** card has no link
and no QR code, and says why; opened through `--tunnel`, the same page carries the tunnel's link,
as the terminal does. The banner says it in one row, which names the way out:

```
  Local:    http://127.0.0.1:8000
  Network:  off — this machine only; start --lan opens the preview to the network, start --mobile also prints a QR code for a phone
```

A phone, a virtual machine, a container or a second machine gets "connection refused" from that
preview: the system refuses the connection before the preview sees it. Three options make the
preview listen on every interface (`0.0.0.0`), and the row then lists the machine's addresses:

| Option | Opens the listener | And |
| --- | --- | --- |
| `--lan` | yes | prints no QR code |
| `-m`, `--mobile` | yes | prints the QR code for the mobile app |
| `--allow-remote-deploy` | yes | lets another machine publish: opening `/deploy` there starts the publish, and it is signed there |
| `--public-url URL` | no | answers as that address too: an `ssh -R` forward and a proxy on this machine connect to `127.0.0.1`; a proxy on another machine also needs `--lan` |
| `--tunnel` | no | dials out |

A preview that is open answers every machine that can reach the port, and it has no login. Another
machine then reads what an explorer needs: the realm (`/about`), the scene's files and bundles,
the comms routes and the launch page. It does not edit, and it does not read the scene's stored
values, its players or its environment: [Who a route answers](#who-a-route-answers) lists each
route.

Without `--port` the preview takes 8000, or the next free port up to 8019, or past that any free
port the system gives; the banner prints the one it took. A port that another program listens on,
on the preview's address or on every interface, is taken. `/mobile-preview` answers `409` on a
preview that answers this machine only, and `404` on an open one whose machine has no LAN address.

`start` has a switch and `deploy` an address (`--host`, [Publish it](#publish-it)) because the two
servers differ in what an address would choose. The preview serves whoever can reach it, and the
addresses it names in links are the ones requests arrive at, so the only question is whether the
network is let in. The signing server of `deploy` is one page for one person, which a creator may
want on one interface and not another. A signing page on a loopback address, `deploy`'s and the
`world` commands' alike, refuses a `Host` that is not a loopback name as the preview does.

The asset-bundle sidecar always listens on `127.0.0.1`: a link for another device names no address
of it, and that device gets its bundles through the realm.

The built-in livekit-server listens where the preview does on Linux: for this machine only that is
`127.0.0.1`, one UDP media port and no TCP media port. That is the case measured: on Linux, two
desktop Explorers and a browser carried chat, voice and avatars through such a server as they do
under `--lan`. On Windows and macOS no run has shown it, so there the server keeps every interface
whatever the preview does, and the `Voice:` line, printed when the server has answered, says that
it listens wider than the preview. The banner does not wait for the server. When one of the
server's ports is taken it takes the next free ones, and one line names the ports it opened. The
CLI tries the ports on the preview's address: where the server listens wider, a UDP port that
another program holds on every interface is not seen by a plain `start` on a system that lets
both bind (Windows is expected to), the server then exits, the line that says so names the port,
and the preview has no voice until the port is free or `--livekit-url` names a server.

On Windows a plain `start` is expected to raise one firewall dialog, for `livekit-server.exe`,
whose answer does not matter to an explorer on the same machine (`--no-livekit` starts no server),
and none for `dcl-scene-cli.exe`: the CLI binds and tries ports on the preview's address only. That
is what is expected, not what a run has shown. What a run on Windows has shown is the other half: a
CLI that tries the UDP media port on every interface raises a second dialog, for
`dcl-scene-cli.exe`. Under `--lan`, `--mobile` and `--allow-remote-deploy` on Windows the banner
says, under the addresses, that other devices connect once Windows Firewall allows `dcl-scene-cli`,
and the `Voice:` line adds that it asks about `livekit-server` too when the built-in server has
answered: the prompt needs an administrator, and until then another device times out.

The preview describes itself (`/about`, content and comms URLs, join links, QR code) as the address
each request arrived at, so one running `start` serves all of these:

| Reached as | What to do | Notes |
| --- | --- | --- |
| `http://127.0.0.1:8000`, `http://localhost:8000` | nothing | the only addresses that get the write token by page load, and a secure context for the web explorer |
| `http://<LAN address>:8000` | `--lan`, or `--mobile`, which also prints the QR code | desktop and mobile clients join; the hosted web explorer cannot (below) |
| `https://<your domain>` behind a reverse proxy on this machine | `--public-url https://<your domain>` (or `DCL_SCENE_CLI_PUBLIC_URL`) | prints that address's join links; this machine's own requests then need the run's token ([below](#who-a-route-answers)); voice needs `--livekit-url wss://…` |
| the same, with the proxy on another machine | `--public-url https://<your domain> --lan` | the proxy reaches the preview at this machine's LAN address |
| `http://<host>:8100` through `ssh -R` to a machine with a public address | `--public-url http://<host>:8100` | the forward asks for that host, which a plain `start` refuses; `start --tunnel help` prints the recipes |
| a public URL with no proxy of your own | `--tunnel` ([Share it](#share-it)) | voice needs `--livekit-url` |

A proxy on this machine that asks the preview as `127.0.0.1` and sends `X-Forwarded-Proto`,
`X-Forwarded-Host` and, when it serves the preview under a path, `X-Forwarded-Prefix` (the prefix
stripped before forwarding) needs no flag to be answered. A proxy that passes on its own `Host`
needs `--public-url`: a plain `start` refuses a `Host` that is not a loopback name. `--public-url`
also covers the proxy that sends none of the headers: a request whose `Host` is that address is
answered as that origin, scheme and path prefix included. Websockets (`/`, `/mini-comms/*`,
`/data-layer`) must be proxied as upgrades.

```
preview.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

```
dcl-scene-cli start --public-url https://preview.example.com
```

A browser lets a page served over https fetch plain http from loopback only. The hosted web explorer
is https, so it plays a preview at `127.0.0.1`/`localhost` or one served over https, and is blocked
on `http://<LAN address>`: the launch page says so in place of the hint and `/play` answers 409 with
the same steps. Editing routes need the token, which a page gets only on this machine: edit from
`http://127.0.0.1:<port>`, or send the `token` of the `start --json` `ready` event as a bearer.

#### Who a route answers

The port has no login. What stands in for one is a test of where a request comes from: the routes
that read or change the developer's own data answer **this machine** only, whatever address the
preview listens on.

What that defends, and what it does not:

- Defended: the scene's stored values, players and environment, the scene's files, and a publish
  signed by the developer's wallet, against (1) another machine on the network; (2) a client of the
  tunnel or of a forward declared with `--public-url`; (3) a web page of another origin in the
  developer's browser: a cross-site request, DNS rebinding, another port of `127.0.0.1` or
  `localhost`; (4) a scene's own code in the embedded player (`/play`), which is same-origin with
  the preview: it does not get the run's token and does not reach these routes with what the
  browser adds by itself.
- Not defended: another account on the same machine and any program the developer runs. A request
  from a loopback address that carries no browser header is trusted when no forward is declared:
  the scene host and the `storage` command rely on it, and a scene played in a native Explorer on
  the same machine makes such requests too. A TCP forward or a reverse proxy nobody declared that
  passes a loopback `Host` and adds no header (declare it with `--public-url`). Whoever reads the
  terminal's output or the `ready` event of `start --json`, which hold the run's token. A script
  that runs in a window of the preview's own origin, which can open one of the preview's pages and
  read it: the embedded player runs a scene's code in a worker, never in a window.

The table is the list the server is built from. One layer in front of every route reads the route's
row and refuses a request the row does not name before the route's code runs, and a test asks
every route as every kind of requester, in every mode.

| Who the route answers | What else it asks | Routes |
| --- | --- | --- |
| whoever reaches the listener | nothing | `GET /`, `GET /about`, `POST /get-scene-adapter`, `POST /signed-login`, `GET /scenes`, `GET /scene.json`, `GET /preview-wearables`, `GET /preview-wearables/{id}`, `GET /feature-flags/{file}`, `GET /content/contents/{hash}`, `POST /content/entities/active`, `GET /content/entities/scene`, `POST /content/entities`, `GET /lambdas/explore/realms`, `GET /lambdas/contracts/servers`, `* /lambdas/{*path}`, `* /explorer/{*path}`, `GET /world/{name}/about`, `* /optimized-assets/{*path}`, `GET /world-content/{name}/contents/{hash}`, `GET /api/problems`, `GET /mobile-preview`, `GET /inspector`, `GET /inspector/`, `GET /inspector/{*path}`, `GET /target`, `GET /deploy/progress`, `GET /scene`, `GET /mini-comms/{room_id}`, `GET /play`, `GET /play/`, `GET /play/{*path}` |
| this machine | the run's token, from this origin, a page without one or an origin of `DCL_SCENE_CLI_ALLOWED_ORIGINS` | `GET /data-layer` |
| whoever reaches the listener gets the page; for this machine, or any machine under `--allow-remote-deploy`, loading it starts the publish | a program's request or a browser's top-level navigation, not `HEAD` | `GET /deploy` |
| this machine | the page's form token | `POST /deploy`, `POST /target/address`, `POST /target/connect`, `POST /target/point`, `POST /target/entrance`, `POST /target/scene/remove`, `POST /target/base`, `POST /storage/target` |
| this machine, or any machine under `--allow-remote-deploy` | the run's token from a browser of this machine | `POST /deploy/preflight`, `POST /deploy/sign`, `GET /api/deploy`, `POST /api/deploy`, `GET /api/info`, `GET /api/files`, `GET /api/catalyst-pointers` |
| this machine, or any machine under `--allow-remote-deploy` | the deploy run's token, and the run's token from a browser of this machine | `DELETE /api/deploy` |
| this machine | the run's token | `POST /scene-json`, `POST /scene-thumbnail` |
| whoever reaches the listener gets the page; this machine gets what it shows | the run's token from a browser, unless it is a top-level navigation | `GET /storage` |
| this machine | the run's token from a browser, unless it is a top-level navigation | `GET /storage/export` |
| this machine | the run's token from a browser of this machine | `POST /storage/import`, `GET /values`, `DELETE /values`, `GET /values/{key}`, `PUT /values/{key}`, `DELETE /values/{key}`, `GET /players`, `DELETE /players`, `GET /players/{address}/values`, `DELETE /players/{address}/values`, `GET /players/{address}/values/{key}`, `PUT /players/{address}/values/{key}`, `DELETE /players/{address}/values/{key}`, `GET /env`, `DELETE /env`, `GET /env/{key}`, `PUT /env/{key}`, `DELETE /env/{key}`, `GET /usage/world`, `GET /usage/players/{address}`, `GET /usage/env`, `GET /mini-comms/{room_id}/host` |

"This machine" is a connection from a loopback address, for a loopback name (`Host` is `127.0.0.1`,
`localhost` or `[::1]`), that is not HTTP/1.0 and carries nothing a proxy adds: no `Forwarded`, no
`X-Forwarded-*`, no `Via`, no `X-Real-IP`, `CF-Connecting-IP` or `True-Client-IP`. The listener is
IPv4: `[::1]` is a name a request may ask for, not an address the preview listens on. The tunnel's
replay is not this machine: the tunnel marks what it replays. A reverse proxy on the same machine
is told apart only by what it changes: the `Host` it passes on, a header it adds, or the HTTP/1.0
it speaks (nginx's `proxy_pass` by default). One that changes none of them is this machine to the
preview: nginx with `proxy_http_version 1.1` and its default `Host`, or any proxy that passes the
client's `Host` through (HAProxy's default, nginx's `proxy_set_header Host $host`) for a far client
that names `127.0.0.1`. Declare every proxy and forward with `--public-url`, below. "This machine"
is not "this user": every account and program on the machine reaches the port and passes the test.

A route that is not for everyone also refuses a page of another origin (`Origin` or
`Sec-Fetch-Site`), another port of this machine included; `/data-layer` instead takes this origin,
a page without one (`Origin: null`) and the origins of `DCL_SCENE_CLI_ALLOWED_ORIGINS`. "The run's
token" is the capability token of [Token](#token), as `Authorization: Bearer`, or `?token=` on a
websocket. "From a browser" means the request carries `Origin` or `Sec-Fetch-Site`: the embedded
player makes a scene same-origin with these routes, so a page must hold the token, and a program
(the scene host, `storage --target preview`, curl) sends none. Under `--allow-remote-deploy` the
signing routes and the deploy resource also answer other machines, which hold no token: the flag
lets them in without one, and a browser of this machine still needs it. `DELETE /api/deploy` takes
the deploy run's own token.

The pages answer everyone and draw less for a requester that is not this machine. `/`, `/deploy`,
`/target`, `/scene` and `/storage` carry the run's token and their form tokens only for this
machine's own page load (a browser's top-level navigation), and `/inspector/` the token in its
socket's address on the same terms. Every answer that differs by who asked is sent
`Cache-Control: no-store` and `Vary: Sec-Fetch-Mode, Sec-Fetch-Dest, Cookie, Authorization`, so a
script of the same origin cannot read the developer's page back from the browser's cache. A scene
in the embedded player runs in a worker: it can fetch, and cannot open or frame a page. `/storage`
shows the scene's values, players and environment only to this machine. Loading `/deploy` starts
the release build and the signing run only for a requester who may publish, by a program's request
or a browser's own top-level navigation: `HEAD`, an image tag or a fetch on some page starts
nothing. The forms of `/deploy` and `/target` post from this machine only, also under
`--allow-remote-deploy`: another machine publishes by opening `/deploy` and signing there.

**Behind `--public-url` no request is this machine's by its address or its headers.**
`--public-url` declares that something forwards connections to the preview for clients that are
anywhere, and a forward of bytes (`ssh -R`, socat, a proxy that rewrites nothing) adds no header:
every header of its requests, `Host` included, is the far client's own. So with `--public-url` a
request is this machine's only when it carries the run's token: as the bearer, in `?token=` of a
websocket, or, on a browser's navigation, as the cookie the developer's own link sets. The terminal
prints that link under the public address (`http://127.0.0.1:<port>/?token=…`) and the `ready`
event of `start --json` carries it as `ownUrl`; open it once in the browser you edit from. It is
answered for a loopback name only, with the same address without the token and a cookie that
scripts cannot read and other sites' requests do not carry (`HttpOnly`, `SameSite=Strict`, `Secure`
over https). The cookie alone opens page loads and nothing else: the browser adds it to every
request of the origin, a scene's included, so every other request needs the bearer, which the
pages' scripts send. A browser keeps one cookie jar for all ports of a host: another server on
`127.0.0.1` that the same browser visits receives the cookie. That server is a program on this
machine, outside what is defended; a page it serves cannot read the cookie and is another origin
to the preview. The token is never served to a request that does not hold it. Until the link was
opened, the pages at `http://127.0.0.1:<port>` say to open it. The link and the `ready` event are
credentials: a terminal log or a captured stdout holds them for as long as the preview runs.

The scene host that `start` runs gets the token in its environment. `dcl-scene-cli host` and
`storage --target preview` run in another terminal read it from `DCL_SCENE_CLI_PREVIEW_TOKEN`,
whose value is `<token>@127.0.0.1:<port>`: the token and the one preview it is for. They send it
to that address and to no other, so a preview that moved to another port, or another program
listening where the preview was expected, is not sent the token. `start --public-url` prints the
line that sets the variable, under the link. A script sends `Authorization: Bearer <token>`.

A forward nobody declared cannot be detected: a TCP forward to the preview's port (`ssh -R`,
`ssh -L`, socat) is this machine to whoever reaches its far end. Declare it with `--public-url`.
The same holds the other way around for a published container port or a virtual machine's NAT: the
developer's browser on the host reaches a preview inside the container from an address that is not
loopback, so its pages come without the token and `/data-layer` answers 403. Start that preview
with `--lan --public-url http://localhost:<port>` (`--lan` so that the published port reaches it)
and open the printed link from the host, with the published port in place of the preview's when
the two differ.

The table is the server of `start` and of `deploy`'s signing page, which are one router. The signing
pages of the `world` commands are separate servers and run none of the other tests: on a loopback
address they refuse a `Host` that is not a loopback name; when `DCL_SCENE_CLI_LINKER_HOST` names
another address, `0.0.0.0` included, they answer whoever reaches that address.

### Problems

Every failure is printed as what failed, why, and one or more `→ try:` steps; `--verbose` adds the
full cause chain. An error with no steps of its own still names its root cause and, for the common
ones (refused or dropped connections, DNS, timeouts, TLS, a taken port, permissions, a full disk, a
missing path), the step for it. Exit codes: 1 for a failed command, 2 for a usage error. The log
lines of `--verbose` and `RUST_LOG` go to stderr.

A running `start` survives a failed rebuild, type errors and errors the scene throws: each prints as
a `warning:` and stays open until it stops being true (the next clean rebuild, the next passing type
check, the reload that replaces the throwing code). The open ones are on every preview page, above
the content, and at `GET /api/problems`:

```json
{ "revision": 3,
  "problems": [ { "id": 2, "topic": "types", "at": 1794563175854,
                  "what": "type check failed — 1 error",
                  "why": "src/index.ts(1,32): error TS2322: …",
                  "steps": ["fix the type errors above …"] } ] }
```

`topic` is `build`, `types`, `scene` or `preview`; `revision` moves when the list does. Scene errors
need a client with its MCP port on (the default deep link).

### Play

A build with `PLAY_EMBED_DIR` serves the web explorer at `http://127.0.0.1:8000/play/`
(cross-origin isolated, CSP from `engine/web/csp-policy.mts`; secure context only); otherwise `/play/`
redirects to the hosted web explorer (`DCL_SCENE_CLI_WEB_EXPLORER`) with this preview as its realm.

- Cargo: `scripts/compose-play-embed.sh`, then
  `PLAY_EMBED_DIR=$ONE/engine/deploy/web cargo build -p dcl-scene-cli`.
- Nix: `dcl-scene-cli.override { playEmbed = self.packages.x86_64-linux.engine-web-embedded; }`.

### Token

Each `start` mints a capability token. Writes (`/scene-json`, `/scene-thumbnail`,
`/data-layer?token=`) need `Authorization: Bearer <token>`, else 401. Pages get it only by `<meta>`
on a top-level navigation of this machine ([Who a route answers](#who-a-route-answers)); a program
gets it from the `ready` event of `start --json`. `/data-layer` asks for this machine and the token:
its RPC reads, writes and deletes the scene's files. Behind `--public-url` the token is what makes
a request this machine's, so there the socket answers whoever holds it, through the forward too.
With `--data-layer`, the editor's host listens on a loopback port of its own and admits only the
relay of `/data-layer`, which carries a secret made for each launch of the host: an upgrade without
it, or with an `Origin`, gets 403. The host gets the secret in its environment
(`DCL_SCENE_CLI_DATA_LAYER_SECRET`), never in its arguments: a program of the same user that can
read the environment of the host process can read the secret. The file system that the host gives
the editor refuses each path that leaves the scene folder, symbolic links followed, and works on the
path that it checked. The check and the call are two steps: a second local program that puts a link
in that path between them is not stopped.

On **Scene**, use Left/Right, Home or End to switch editor tabs. In **Shape**, arrow keys
move between parcels; Space or Enter toggles a parcel. **Add spawn area** opens numeric
coordinates as an alternative to drawing. Save or Cancel finishes the spawn draft.
Errors stay visible until dismissed; successful saves are announced briefly.

### Driving a preview from a program

`start --json` is the run a parent program reads (the Creator Hub, a script): stdout carries one
JSON object on each line and nothing else, each with an `event` field. The text of the terminal
form (the join block, notes, warnings, the output of a custom `scripts.build`) goes to stderr.
Keys are camelCase and paths are absolute.

`ready`, once, when the preview serves and its links are known:

```json
{"event":"ready","port":8000,"url":"http://127.0.0.1:8000","editorUrl":"http://127.0.0.1:8000/inspector/","webUrl":"https://decentraland.org/bevy-web/?preview=true&realm=http://127.0.0.1:8000&position=0,0","deepLink":"decentraland://realm=http%3A%2F%2F127.0.0.1%3A8000&position=0%2C0&local-scene=true&dclenv=org&multi-instance=true&skip-auth-screen=true","dataLayerUrl":"ws://127.0.0.1:8000/data-layer","token":"…","clientsOpened":[]}
```

`deepLink` is the link of the `desktop:` row, with the flags of this run in it (`--skip-auth-screen`
and `--multi-instance` included), and `webUrl` is the
one `--web` opens. `dataLayerUrl` is `null` without `--data-layer`; `editorUrl` is `null` without
`--data-layer` or with no `/inspector/*` UI installed. `clientsOpened` lists the clients
(`desktop`, `web`) for which the opener of the system (`xdg-open`, `open` on macOS, `explorer` on
Windows) started: the `desktop:` row prints on every run, so read this field, not the row, to know
whether a client was started. It is `[]` when the run opened nothing, as with `--explorer-alpha
--no-client`. A started opener does not say that the client is installed or came up.

`client-failed`, after `ready`, for each client whose opener did not start or ended with an exit
status that is not 0:

```json
{"event":"client-failed","client":"desktop","message":"xdg-open ended with exit status: 3"}
```

When the opener did not start (`xdg-open did not start: …`), the line comes directly after
`ready`, the client is not in `clientsOpened`, and the terminal note names the client (`could not
open the desktop client automatically — open the URL above manually`). When the opener started,
the client is in `clientsOpened` and the line comes when the opener ends, with no limit on the
wait. An opener that stays until its application exits gives the status of that application, so a
late `client-failed` can come from the application and not from the launch. An opener that a
signal ends gives no line. On Linux and macOS the opener runs in a process group of its own, so a
Ctrl-C in the terminal of the CLI does not go to it. On Windows the status of `explorer` is not
read.

`ownUrl` is in the line only with `--public-url`: the developer's own link, the launch page with
the token ([Who a route answers](#who-a-route-answers)).

`token` is the capability token of [Token](#token), the one `/data-layer?token=` and the preview's
writes ask for. It is on stdout for the parent process, which already owns the project folder; any
program that can read that pipe can write to the project through this preview while it runs. Do
not copy these lines into a log that others read. The token ends with the process.

With `--data-layer`, a parent opens `dataLayerUrl` with `?token=<token>` added (or the
`Authorization` header) and speaks `@dcl/rpc` to the `DataService` module; the host listens before
`ready` prints. The socket admits a request with no `Origin` (a program), a request from a page
of the preview, and a request with `Origin: null`, which a browser sends from a sandboxed frame
and from a `data:` document. A page on another origin that opens the socket for the parent, such
as the Creator Hub editor page, gets 403 unless the parent names its origin in
`DCL_SCENE_CLI_ALLOWED_ORIGINS` when it starts the CLI. The origin check does not stop a page
that sends `Origin: null`: the token is the gate for such a page, as it is for a program. The
host needs `node` on `PATH`.

`rebuild`, for each rebuild that wrote the scene's output while the preview runs:

```json
{"event":"rebuild","output":"/scenes/my-scene/bin/index.js","changed":["/scenes/my-scene/src/index.ts"],"durationMs":41}
```

`output` is the absolute path of the `main` file of scene.json, for the built-in bundler and for a
`scripts.build` alike; the chunks the built-in bundler writes beside it are not named. `changed` is
the saved files that started the rebuild, sorted, each once. A first build that failed and then
passes after a save is a `rebuild` too, with the same `output`. A save that changes a model alone
reloads that model and prints no event.

`build-error`, for each build that failed, the first build included (it can come before `ready`):

```json
{"event":"build-error","message":"package.json scripts.build failed (exit status: 1)","detail":"the SDK ran no build of its own, and a preview keeps serving the last good bundle","steps":["fix what the build script reported above; its output is the whole story","run it on its own to iterate faster: npm run build"]}
```

`message`, `detail` (or `null`) and `steps` are the what, why and `→ try:` steps of
[Problems](#problems); the same failure stays at `GET /api/problems` until a rebuild passes. Type
check failures print no event: read them there (`topic` `types`).

A first build that fails does not end a run that watches the project: the events are `build-error`,
then `ready` (the server runs), and a later save that builds gives `rebuild`. With `--no-watch` the
same failure ends the run with `error`.

The one line of a corrected `tsconfig.json`
([The scene's tsconfig.json is corrected](#the-scenes-tsconfigjson-is-corrected)) is on stderr, and
the write is a save as any other: a `rebuild` follows it, which writes nothing.

`error`, once, when the run fails and exits with code 1:

```json
{"event":"error","message":"port 8000 is already in use","code":"port-in-use"}
```

`message` is the first line of the error text, without colour. The full text stays on stderr, as
without `--json`. `code` is a stable word for a cause the CLI knows, and `null` for all other
causes:

| `code` | Cause |
| --- | --- |
| `port-in-use` | A different process listens on the port of `--port`. |
| `no-scene` | The folder has no `scene.json`. |
| `no-directory` | The folder of `--dir` does not exist. |

A stop that you request (Ctrl-C, exit code 0) prints no event. A command line that the CLI cannot
parse prints no event: the exit code is 2 and the usage text is on stderr.

`deploy --json` and `deploy --programmatic` print the same `error` event when the run fails
([Driving a deploy from a program](#driving-a-deploy-from-a-program)).

The token is in the `ready` event only: stderr does not carry it.

### Voice and multiplayer

The embedded LiveKit uses 7880-7882; `--no-livekit` and `--tunnel` use the ws-room (no audio). An
external server takes the `--livekit-*` flags or `LIVEKIT_URL`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET`. Unity needs `--accept-untrusted-realm` and
`--gatekeeper-url http://127.0.0.1:8000/get-scene-adapter`. macOS cargo builds embed no server.

```
dcl-scene-cli host [--dir D] [--preview http://127.0.0.1:8000] [--room room-1]
```

With `"authoritativeMultiplayer": true`, `start` also runs the bundle headless as the server (voice
off); `--no-host` skips it; `host` runs only the server. The server joins through
`/mini-comms/<room>/host`, which answers this machine's programs: a page joins there only with the
run's token, since whoever joins replaces the server. Against a preview behind `--public-url`,
`host` reads the run's token from `DCL_SCENE_CLI_PREVIEW_TOKEN`
([Who a route answers](#who-a-route-answers)).

### Storage

```
dcl-scene-cli storage scene|player|env get|set|delete|list|clear [KEY]
                    [--value V] [--address 0x…] [--prefix P] [--limit N] [--offset N]
                    [--confirm] [--json] [--dir D] [--target local|preview|org|zone|URL]
                    [--preview http://127.0.0.1:8000] [--sign-key FILE]
dcl-scene-cli storage target [local|org|zone|URL] [--dir D]
dcl-scene-cli storage export [--out FILE] | import FILE [--merge]
```

The preview serves the storage service's routes from `.dcl-one/storage.sqlite` or forwards them,
signed, upstream; a bare command acts where the preview's **Storage** tab points. Every one of
these routes, reads included, answers this machine only
([Who a route answers](#who-a-route-answers)): the scene host, this command and the **Storage** tab
are their clients. `--target preview` against a preview behind `--public-url` sends the run's
token, from `DCL_SCENE_CLI_PREVIEW_TOKEN`.

Browser imports merge by default. Unchecking **Merge with existing values** requires
confirmation before replacing every local scope. JSON values are parsed; quote a string
such as `"true"` to keep it as text. Environment values are always text. Use Previous/Next
to browse larger listings.

## Share it

```
HTTP_SERVER_HOST=0.0.0.0 HTTP_SERVER_PORT=9000 TUNNEL_TOKENS=SECRET dcl-preview-tunnel  # public host
dcl-scene-cli start --tunnel wss://tunnel.example:9000 --tunnel-token SECRET            # your machine
```

The relay is configured by environment (`dcl-preview-tunnel --help`). It refuses to start without `TUNNEL_TOKENS` unless `TUNNEL_ALLOW_ANONYMOUS=true` (a local relay only). A trunk closed with 4401 had a wrong or missing token; 4409 means no free tunnel id or the relay is at `TUNNEL_MAX_AGENTS`.

Prefer `--tunnel-token-file` or `DCL_SCENE_CLI_TUNNEL_TOKEN`.

## Publish it

```
dcl-scene-cli deploy [--dir D] [-t|--target-server CATALYST-DOMAIN-OR-CONTENT-URL]
                     [--sign-key FILE] [--skip-build] [--skip-validations] [--force-upload]
                     [--dry-run] [--timestamp MS] [-y|--yes] [-b|--no-browser] [--ci]
                     [-p|--port N] [--host ADDRESS] [--language CODE]
                     [--programmatic] [--deploy-token TOKEN] [--[no-]optimize-textures]
                     [--[no-]keep-source-textures] [--no-tsconfig-edit]
dcl-scene-cli export-static [--dir D] [--destination DIR] [--timestamp MS|RFC3339] [--skip-build]
                            [--realmName NAME --baseUrl URL [--commsAdapter URL]]
                            [--no-tsconfig-edit]
dcl-scene-cli world access show|edit <name>
dcl-scene-cli world access set    <name> --public | --password S | --user U... --community C...
dcl-scene-cli world access add|remove <name> --user U | --community C
```

`deploy` signs in a browser on the preview server, or headlessly with `--sign-key FILE` or
`DCL_PRIVATE_KEY` (the flag wins; every signing command, `unpublish`, `storage` and the
`world` writes included, takes both). Worlds go to the worlds server, parcels to the first healthy
public catalyst (`--target-server` / `DCL_SCENE_CLI_TARGET_SERVER` override); only content missing
from `/available-content` is uploaded (`--force-upload` or `DCL_SCENE_CLI_UPLOAD_ALL=1` sends all).
Before signing, scene.json's media permissions and the 50 MB per-file limit are checked;
`--skip-validations` skips both, as a custom `--target-server` does implicitly (its limits are its
own). `--skip-version-checks`, `--https`, `--multi-scene` and `--language CODE` are accepted for
upstream parity: there is no SDK version check, the signing page is served on loopback (a secure
context already), deploying beside a world's other scenes is the default (`--replace-world-scenes`
is the opt-out), and the text of this CLI and of its signing page is English only (the language
code changes nothing).
Also `unpublish` and `pack`.

The signing server of `deploy` listens on `127.0.0.1` only, so no other machine can connect to its
port. `--host ADDRESS` selects another address (an IP address; `DCL_SCENE_CLI_LINKER_HOST` is the
same setting from the environment, and the flag wins). A creator who opens the pages of this
server from another device passes `--host 0.0.0.0`.
A signing server on a loopback address answers a request that asks for it by a loopback name, as
the preview does: any other `Host`, and none, gets `403` with the way out (`DCL_SCENE_CLI_LINKER_HOST`).
`--host` does not change who can sign: the signing routes answer this machine only, through a
loopback address. Remote signing, where they answer other machines too, is on when
`DCL_SCENE_CLI_LINKER_HOST` is an address that is not loopback and the server does not listen on a
loopback address. The CLI reads the flag and the variable once, before the build: the listener, the
printed URLs and the signing routes follow that one result. While remote signing is off, `--host`
with one address that is not loopback (a LAN address) is a usage error with exit code 2, because
the server would refuse each request to that address: pass `--host 0.0.0.0`, or set the variable to
the address. The printed URLs name `localhost` for `127.0.0.1` and `0.0.0.0`, and the address
itself for another address. Under the signing URL the CLI prints how another device can sign: set
`DCL_SCENE_CLI_LINKER_HOST=0.0.0.0` and run the command again. A run with `--host` on a loopback
address does not print that note, because the flag wins and the variable does not open that run.
With remote signing on, a server on `0.0.0.0` prints the note to replace `localhost` with the
address of this machine. A server on one address prints no note: the URL names that address.
The signing page of the `world` commands reads `DCL_SCENE_CLI_LINKER_HOST` by the same rule: the
value is an IP address, and a value that is not one stops the command. Its URL and its note follow
the same rules. The name `localhost` is the
one exception: `deploy` and the `world` commands read it as `127.0.0.1`. These commands have no
`--host`.

### Driving a deploy from a program

`deploy --programmatic` is the run the Creator Hub (or any script) drives: no browser, no
narration, and stdout carries two JSON lines. The first, `{"event":"ready",…}`, arrives when the
signing server is up and names its `url` (the signing page, `#token=` appended), the `api`
resource, the `deployToken`, the `entityId` to sign and, for a world overwrite, the
`deleteScenesFromWorldPayload` to sign too. The last, `{"event":"state",…}`, is the final
deployment state, after which the process exits (non-zero unless `phase` is `deployed`).
`--deploy-token` fixes the token (at least 16 characters); by default it is random per run.
With a signing key the run never starts a server and prints only the final state line.

A run that fails prints one line more, the `error` event of
[`start --json`](#driving-a-preview-from-a-program), as the last line of stdout before the exit
with code 1:

```json
{"event":"error","message":"port 8000 is already in use","code":"port-in-use"}
```

`message` is the first line of the error text and `code` is `port-in-use` (the port of
`deploy --port`), `no-scene`, `no-directory` or `null`, with the same meaning as for `start`. The
failure can come before the server starts (no scene, a taken port, a refused token) or during the
deploy (the upload). The full text stays on stderr, and its `→ try:` step for a taken port names
`deploy --port`. The line has no token in it.

- `deploy --programmatic`: the line follows the final `state` line, which has `phase` `failed`
  and the full text in `error.message`. Read the final state from the last `state` line, not from
  the last line of stdout.
- `deploy --json` without `--programmatic`: the line is the only line of stdout. A deploy that
  passes prints the result document and no event.

There is no `error` event for a stop that the caller requests: a cancel through
`DELETE /api/deploy` (the `state` line says `cancelled`), or SIGINT and SIGTERM (the exit code is
then 1 or 130, and a programmatic run that waited for the signature prints its `state` line). A
command line that the CLI cannot parse prints no event and exits with code 2, and so does a
`--host` that needs remote signing. A run without `--json` and without `--programmatic` prints no
event.

The resource is upstream's `/api/deploy` contract:

- `GET /api/deploy` answers the state: `{phase, upload, result, error, cancelRequested}` with
  `phase` one of `awaiting-signature`, `undeploying`, `uploading`, `deployed`, `failed`,
  `cancelled`; `upload` is `{stage, sentBytes, totalBytes, completedBatches, totalBatches}` while
  bytes move (`stage` `checking`, `uploading` or `processing`), `result` is `{entityId, message}`
  once deployed, `error` is `{code, message}` with `DEPLOY_FAILED` or
  `DEPLOY_CANCELLED_AFTER_UNDEPLOY` (a plain cancel has no `error`). With
  `Accept: text/event-stream` every change is a `state` event (a `: ping` comment every 15 s) and
  the stream ends after the final state, so close the EventSource then.
- `POST /api/deploy` takes the linker's `{address, authChain, chainId?, deleteSignature?}` (the
  entity id is the last link's payload) and signs the run: with `Prefer: respond-async` it answers
  `202` at once (`Location: /api/deploy`, `Preference-Applied: respond-async`, the state as body)
  and the run is followed through `GET`; without it the answer is the final state, or a `400`
  `{message}` when the upload fails. A body that is not JSON, misses fields or signs a stale entity
  id is `400` before anything runs; a run that already started or ended is `409` with its state,
  so of two posts at once one gets the `202`. The run is not tied to the request: when the client
  goes away the deploy still runs to its end, and `GET` tells the result.
  A browser of this machine posts with the run's token, which the signing page holds; a program
  sends none.
- `DELETE /api/deploy` cancels with the token in `X-Deploy-Token` (`403` without it, and to a
  requester the `GET` routes refuse): `202` with the
  state when the run is cancelled (before the signature) or cancelling (the upload is dropped unless
  every byte is already out, when the server's answer is the truth); `409` with the state once the
  run ended or while a world's previous scenes are being removed, after which the result is
  `DEPLOY_CANCELLED_AFTER_UNDEPLOY`.
- `GET /api/info` is what the signing page shows (`baseParcel`, `parcels`, `rootCID`, `title`,
  `description`, `isWorld`, `world`, `deleteScenesFromWorldPayload`, `targetContent`, `multiScene`,
  `skipValidations`, `isPortableExperience`; `landRegistry`, `estateRegistry` and `debug` are null
  and false, there is no chain-side check here); `GET /api/files` lists `[{name, size}]`.
- `GET /api/catalyst-pointers` answers `{"catalysts":[{"timestamp":…,"entityId":"…","url":"…"}]}`:
  the entity that each server has at the base parcel of the scene (`POST <content>/entities/active`
  with that parcel). The list is the content server of the run; when that server is a member of
  the catalyst rotation, the list is each member, `url` its catalyst address. A server with no
  entity there, or one that answers with a failure, has `"entityId":""` and no `timestamp`; a
  server that gives no readable answer is not in the list. The route does not end the run.
- Every route of this API answers this machine only
  ([Who a route answers](#who-a-route-answers)): `403` to another peer, to the tunnel, to a request
  through a proxy and to one whose `Host` is not a loopback name. Remote signing
  (`DCL_SCENE_CLI_LINKER_HOST`, as above, or `start --allow-remote-deploy`) opens them to other
  machines. A page of another origin gets `403`, with remote signing too, and a browser of this
  machine gets `401` without the run's token: a scene in the embedded player is such a browser.

Differences from upstream: `/api/catalyst-pointers` asks the servers of this run, not the catalyst
list of a chain, `chainId` is ignored, and the same routes serve the preview's own signing
page too, so a run started by hand can be cancelled from that page's button when its URL carries
the token.

`export-static` writes the scene (or every workspace member) as a content server stores it: each
publishable file under its hash, the entity file under its id (no pointers), and prints each scene's
`urn:decentraland:entity:<id>` (`?=&baseUrl=<URL>/` appended with `--baseUrl`). `--realmName` also
writes `<destination>/<NAME>/about`, a realm whose `scenesUrn` is the export and whose comms adapter
is `--commsAdapter` (default `offline:offline`); serve the folder at `--baseUrl` and an explorer
joins it by `realm=<baseUrl>/<NAME>`. `--destination` defaults to the current folder and is refused
when it is the project folder or a folder above it; a folder inside the project (`--destination out`)
is fine, and its files stay out of the entity.

### Optimized textures

With the project's setting on, `start` imports the textures GLB and glTF models sample in the
background: the images become UASTC KTX2 (`-uastc -ktx2 -uastc_level 1 -uastc_rdo_l 1.0`, sRGB for base
colour and emissive, `-normal_map` for normals, `-linear` otherwise), resized to at most 1024 px in
whole 4x4 blocks. The encoder is the Basis Universal WASI build pinned in `basisu-release.lock`, run
in-process with one instance per core (all cores but one in the background); its output is
byte-identical on every machine. The import runs at startup and after every saved change, never
blocks the preview, and queues one more run when changes arrive during a run. A run whose inputs are
unchanged does nothing, and with the setting off a run encodes nothing; a deploy that turns it on
queues the next run. Your files are never changed: rewritten models and KTX2 files are staged in
`.dcl-one/optimized-textures/` with a `manifest.json` and a cache keyed by source bytes, encoder and
settings. A texture that can't gain (too small, undecodable) is recorded there too, so it isn't
retried; an encoder failure is retried by the next run. A save that changes no image or model
re-reads, re-hashes and re-encodes nothing. Staged files the current import or deploy no longer uses
are deleted after it, and with the setting off the stage is emptied. One dcl-scene-cli at a time
writes a project's stage: a `deploy` in another terminal waits for the preview's import, and the
other way round. With the setting off nothing is locked or created.

Serving and publishing them is a per-project setting in `.dcl-one/settings.json`
(`{"optimizeTextures": true, "keepSourceTextures": false}`), off by default. `--optimize-textures`
and `--no-optimize-textures` on `start` or `deploy` set and store it; later runs and the preview
page's Deploy read it back. With it on, models are rewritten with `KHR_texture_basisu` and no
fallback, and each texture is published beside its model as `<sha256>.ktx2` (no `..` in the URI; the
same texture in several folders is uploaded once, by content hash). An image stays as it was when its
KTX2 is not smaller, it fails to decode, or it is sampled both as colour and as data (one KTX2
cannot be sRGB and linear at once).

The preview applies a finished import in one swap: until then it serves the previous optimized
files, never part of a run. A model you edit is served from your file, with the originals it names,
until the import stages its new copy. Rewritten models are staged under names taken from their bytes, so a run
never rewrites a file the preview is serving. `start` sends no reload when an import finishes. Each
import sends its status on the live-reload socket instead, as a JSON text frame only:
`{"type":"TEXTURE_OPTIMIZATION","payload":{sceneId,state,done,total,failed,bytesBefore,bytesAfter,enabled,replay}}`.
There is no binary `WsSceneMessage` for it: the Unity explorer's preview socket treats every binary
frame other than `UpdateModel` as a scene update, so a binary status would reload the scene each time,
and it ignores text frames.
`state` is `RUNNING` while textures are encoded (at most every 500 ms), then `READY` or `FAILED` once.
`READY` is sent only when the optimized files or the setting changed. A client connecting later gets
each project's last status first, marked `replay`. The next reload, from a save or from the client, serves the new files.
The Bevy Explorer's HUD shows the status as one toast per scene: the progress while textures are encoded, then
the size saved with a **Reload** button, or how many textures stay PNG. It shows nothing when the
setting is off. A replayed `READY` offers Reload only when the HUD showed that scene's progress
before the socket dropped.

`deploy`, `pack` and `export-static` with the setting on finish in the foreground whatever the cache
lacks, with a progress line, before they read the payload; a warm cache costs nothing. They read
their payload through their own run's files, so a deploy from the preview page doesn't change what
the preview serves. They never publish a half-optimized scene: a texture that fails alone keeps its
original, and a failed run stops the command.

An original image only GLB/glTF models used is left out of the upload when no published `.js`,
`.json`, `main.crdt` or `.composite` names it. A name is its file name anywhere, or its bare stem in
quotes or after a folder (`'wall'`, `"wall"`, `` `wall` `` or `'images/wall'` keeps `wall.png`). Image
URIs a model gives that name no scene file (a Windows path) are searched too. `deploy` warns about every original it
leaves out, since scene code that builds texture paths at runtime would get a 404 for them. It also
lists the originals it treats differently from the preview's last import: the deploy searches the
files it uploads, release build included, and the preview the files it serves. `--keep-source-textures` (stored like the setting)
keeps every original. Standalone SDK `Material` and UI textures are not converted. Clients without
KTX2 support (Unity's local raw-glTF preview, older Bevy explorer builds) show the models
untextured; Unity production needs abgen's KTX2 support. See
[the ADR](../../docs/adr/2026-11-06-opt-in-uastc-texture-upload.md). The encoder's license and
notice are `LICENSE.basis_universal` and `NOTICE.basis_universal`.

## Reference

Ports: 8000 preview, 5175 abgen, 7880-7882 LiveKit. Scene files (never deployed): `bin/`,
`.dcl-one/`, `.dcl-cache/`, `.dcl-optimized-assets/`.

Environment: `DCL_SCENE_CLI_CATALYST` (default `https://interconnected.online`),
`DCL_SCENE_CLI_CATALYST_ROTATION`, `DCL_SCENE_CLI_WORLD_BASE`, `DCL_SCENE_CLI_SOCIAL_API`,
`DCL_SCENE_CLI_FEATURE_FLAGS`, `DCL_SCENE_CLI_CONTENT_CACHE_MAX`, `DCL_SCENE_CLI_WEB_EXPLORER`,
`DCL_SCENE_CLI_ALLOWED_ORIGINS`, `DCL_SCENE_CLI_PUBLIC_URL`, `DCL_SCENE_CLI_LINKER_HOST`,
`DCL_NO_TSCONFIG_EDIT`, `DCL_PRIVATE_KEY`, `ABGEN_BIN`; build time `PLAY_EMBED_DIR`, `DCL_SCENE_CLI_SITE` (the
operator's site origin, no default), `BASISU_EMBED_WASM` (a downloaded copy of the pinned
encoder, for offline builds; still sha256-checked) and `TYPESCRIPT_EMBED_CACHE` (a folder with the
tarballs of `typescript-release.lock` under `<version>/`, for offline builds; still sha256-checked).

`--json` anywhere on the line prints the command's result as one JSON document on stdout and
nothing else there; the other commands have no result document. Errors, and the
`Continue? (y/N)` question of a deploy, go to stderr; the text that the command prints without
`--json` is not printed, and the output of a custom `scripts.build` goes to stderr. `start` prints
JSON lines instead ([Driving a preview from a program](#driving-a-preview-from-a-program)). A build
that corrects the scene's `tsconfig.json` says so on stderr, in the one line it prints without
`--json`, also for `build --json`, whose stdout stays empty; with `--verbose`, so does one that
could not write the file. No document has a member for it.

- `export-static` gives `{scenesUrn, destination, entities}` as upstream does, and three keys
  more: `entityFiles`, the path of each entity file (`<destination>/<entity id>`) in the order of
  `entities`; `contentFiles`, one list for each entity in the same order, with the content files
  that the entity names, in the order of its `content` (`file` is the path in the scene, `hash`
  is the content hash); and
  `aboutFile`, the realm file `--realmName` wrote, else `null`. Each content file is at
  `<destination>/<hash>`, beside the entity files. The list has each file of the scene, also
  a file that an earlier export wrote and this run kept. A path that is not UTF-8 is written as
  the CLI shows it, with `�` in the place of each part that is not.

  ```json
  { "scenesUrn": ["urn:decentraland:entity:bafkrei…?=&baseUrl=https://static.example/scenes/"],
    "destination": "/scenes/my-scene/out", "entities": ["bafkrei…"],
    "entityFiles": ["/scenes/my-scene/out/bafkrei…"],
    "contentFiles": [[{ "file": "scene.json", "hash": "bafkrei…" },
                      { "file": "bin/index.js", "hash": "bafkrei…" }]],
    "aboutFile": null }
  ```

- `deploy` gives `{entityId, message}`. A deploy that fails gives no document: stdout holds one
  `error` event ([Driving a deploy from a program](#driving-a-deploy-from-a-program)).
- `init --template` and `init --github-repo` give the project folder and the packages its
  `package.json` names (`dependencies` and `devDependencies`) that the vendored `node_modules`
  does not carry. `missingDependencies` has the names. `missingPackages` has, for each name, the
  `range` that `package.json` asks for: the text of the value (a version range, a tag, a URL or a
  path), or `null` when the value is not text. A package that the two sections name has the
  range of `dependencies`. The two lists are sorted by name; each is `[]` when the vendored
  `node_modules` carries all the packages, and `null` with `--skip-install`, which installs nothing:

  ```json
  { "dir": "/scenes/my-scene", "missingDependencies": ["@dcl-sdk/utils"],
    "missingPackages": [{ "name": "@dcl-sdk/utils", "range": "^1.2.0" }] }
  ```

  A package is missing when `node_modules` has no folder for it; the command does not compare the
  version of a package that is there with the range. The exit code is 0 when the project was
  written, with or without missing packages: installing them is the caller's step. A failed
  download or unpack exits 1 with no document.
- `init --node-modules-only` gives one document, with `--missing-only` and without. With
  `--missing-only` it has the project folder, the packages it installed and the packages it kept
  (the two lists sorted by name). `installed` has each package that `node_modules` did not have;
  an entry that was not a package (no `package.json` with a `version`) is in this list, not in
  `kept`. `version` is the version in the `package.json` of the kept package, always a text, and
  `archiveVersion` is the version that the command installs. `stoppedExtraction` is `true` when
  `node_modules/.dcl-one-archive` is empty: `installed` then has each vendored package, and
  `kept` is `[]`. With `--dry-run`, `dryRun` is `true`, nothing is written, and `installed` has
  the packages that a run without `--dry-run` installs. The warnings stay on stderr:

  ```json
  { "dir": "/scenes/my-scene", "dryRun": false, "installed": ["@dcl/ecs", "typescript"],
    "kept": [{ "name": "@dcl/sdk", "version": "7.0.0", "archiveVersion": "7.29.1" }],
    "stoppedExtraction": false }
  ```

  Without `--missing-only` the document has the same keys. `installed` has each package that the
  command wrote: the twelve vendored packages, or `[]` when the command wrote nothing
  (`node_modules` already had the vendored packages of this CLI, or another tool installed the
  folder and the command kept it). `kept` is `[]`: this mode does not list the packages of a
  folder. `dryRun` is `false`. `stoppedExtraction` is `true` when `node_modules/.dcl-one-archive`
  was empty at the start; the command then does the install again and writes the record.

`--ci` on `start`, `deploy` and the `world` writes, or `CI` set in the environment, makes the run
non-interactive: no colours, spinners, re-floated banners, QR codes, prompts or browser windows
(`init` takes the default project kind, `deploy` refuses an implicit public target without `--yes`).

Tests: `cargo test -p dcl-scene-cli` needs a toolchain and `node`; gated suites are in
docs/testing.md.

### Creator Hub integration

`--data-layer` serves the inspector at `/inspector/` and its data layer at `/data-layer`. An editor
page on another origin that opens `/data-layer` needs its origin in `DCL_SCENE_CLI_ALLOWED_ORIGINS`:

```sh
DCL_SCENE_CLI_ALLOWED_ORIGINS=https://example.org dcl-scene-cli start --dir ./my-scene --data-layer
```

UI Designer: install `@dcl/inspector` (verified 7.46.1), run
`bash scripts/install-ui-designer-runtime.sh /path/to/@dcl/inspector`, set `DCL_ONE_INSPECTOR_DIR` and
start with `--data-layer`.
