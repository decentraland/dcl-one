# ADR: TypeScript 7 in every workspace

- Status: Accepted
- Date: 2026-12-08

## Context

TypeScript 7 is the native compiler. It has no JavaScript compiler API, typescript-eslint does not
load on it, and it rejects tsconfig settings that TypeScript 5 and 6 accepted: `baseUrl`, a `paths`
target that does not start with `./`, `moduleResolution: node`, `downlevelIteration`,
`suppressExcessPropertyErrors` and others.

Before this decision the tree held three major versions. The Explorer page, `/play`, the Creator
Hub, `library/protocol` and the tooling projects were on 7.0.2. The SDK workspace pinned 5.0.4 and
`library/hashing` 5.9.3. The scene CLI templates pinned 6.0.3, and the scene CLI ran the
TypeScript a scene installed, 5, 6 or 7: a scene was checked by whichever compiler it installed.
The movement and bridge scenes installed published SDK snapshots, so their lockfiles held
TypeScript 5.

## Decision

Every workspace pins `typescript` 7.0.2 and holds no TypeScript 5 or 6, direct, transitive or by
alias. A workspace follows the rule from the change that moves it, and this record gains what
that change decides. Two workspaces are still to move: `library/ui` pins 6.0.3, and `apps/sites`
pins 7.0.2 and holds 6.0.3 under the alias `typescript6`.

- The SDK workspace (`library/js-sdk-toolchain`), `library/hashing` and the scene CLI
  (`apps/dcl-scene-cli`) move in one change. A scene CLI built before it runs the
  `typescript/lib/tsc.js` a scene installs, and a scene on the SDK built here installs
  TypeScript 7.0.2, whose `tsc.js` starts the native compiler.
- `@dcl/sdk-commands` and `dcl-scene-cli` always type-check a scene with their own TypeScript
  7.0.2, never one the scene installed. A scene that built before keeps building, with nothing
  for its creator to do and almost no output. A field test on 129 real scenes set the rules
  (127 of them install from the registry and are built; the other two do not install and are
  out of every count below):
  - What the scene's own `tsconfig.json` sets is corrected in that file, because the creator's
    editor reads it: a removed or unknown option is deleted, each `paths` target starts with
    `./`, and `moduleResolution` `node`, `node10` or `classic` becomes `bundler` (the bundler
    never resolved the `classic` way, so a scene on it already built with the files `bundler`
    finds). The rest of the file is kept. One line says the file changed, with its path from
    the scene's folder. The tool writes only the scene's own file, in one pass, and not when
    the file changed between its read and its write.
  - Where the scene's own `baseUrl` is removed, the entry `"*": ["<its folder>/*"]` is always
    written to `paths`, in a new `paths` when the file has none or sets it to `null`; a `"*"`
    entry the file has is kept, and the effective configuration adds nothing to one either. A
    `baseUrl` that starts at a root gives targets from that root. The tools do not read the
    scene's sources to decide it: an entry too many costs one failed lookup for a bare name, an
    entry too few breaks an import the search did not see. On any doubt an edit falls to the
    safe side: the setting stays, or the entry is written.
  - An edit is made to the text of the file. The tool then parses the result and compares it
    with the document the edit means, each setting in the object it belongs to; when the two
    differ, nothing is written.
  - What a file the scene extends sets changes nothing on disk and prints nothing. Every
    `@dcl/sdk` published before this change sets `moduleResolution: node`, `downlevelIteration`
    and `suppressExcessPropertyErrors` in the file that scenes extend; a creator did not write
    them.
  - The compiler and the bundler get an effective configuration at check time: the settings of
    the whole chain, without the options TypeScript 7 removed or does not know, with `node`
    resolution as `bundler`, and with `strict` false when no file sets it, since TypeScript 7
    turned that default on. Each tool writes it when the scene's own file does not already say
    the same, or when a file of the chain has white space between its tokens, a control
    character inside a string, a name given twice in one object or a `//` comment that a
    carriage return ends, that the compiler reads and a strict reader of JSON with
    comments, as the CLI's bundler is, does not, in the scene's `.dcl-cache/` folder, which has a `.gitignore` of its own:
    `sdk-commands` to `.dcl-cache/sdk-commands/tsconfig.json`, the scene CLI to
    `.dcl-cache/tsconfig.json`, where it keeps the stamp of its type check. Neither writes
    under `node_modules`: both tools read a `node_modules` folder as "packages installed", a
    build never makes one, and a scene whose packages are installed in a folder above it gets
    the same configuration. The file written before is compared only when it is a plain file
    of the expected length; a link in its place is replaced. The scene CLI's stamp is of the
    file the compiler was given: a change of the installed SDK's tsconfig, or of the effective
    configuration, is another check.
  - The file an `extends` value names is found by its path, or as a package in `node_modules`:
    a file, the `tsconfig` of its `package.json`, its `tsconfig.json`. A value that only a
    package's `exports` or `imports` resolve (a `#` name, a package whose `package.json` has
    `exports`) is the compiler's to read: the tools name no file, write no configuration, and
    the compiler reads the scene's own file. A `package.json` is read up to 1 MiB and 64
    levels deep, once for a chain; one that does not read has no member. A chain is read up to
    128 files and 128 `extends` values; past them the compiler reads the scene's own file.
  - `bundler` honours the `exports` of a package and `node` did not, which broke real scenes.
    Wherever `node` becomes `bundler`, in the scene's file, in the effective configuration and
    in the SDK's `types/tsconfig.ecs7.json`, `resolvePackageJsonExports` and
    `resolvePackageJsonImports` are `false`.
  - An edit never leaves the file unfit for the SDK the scene was written for. The compilers
    before TypeScript 7 reject `bundler` beside `module: commonjs`, so there the file keeps
    `node` and only the effective configuration changes. The same holds for `baseUrl` and
    `paths` when a file the scene extends sets one of the two.
  - No tsconfig setting of these stops a build. A file the tool cannot write is left as it is,
    and the build goes on with the effective configuration; each tool says why only when asked
    for details (`DEBUG=1`, `--verbose`).
  - `--no-tsconfig-edit`, on each command that corrects the file, turns the edit off: no write,
    no line, and the build reads the effective configuration. The default is to edit. The
    environment variable `DCL_NO_TSCONFIG_EDIT=1` is the same option in both tools; the scene
    CLI sets it for a scene's build script, so a nested `sdk-commands` or CLI follows it.
    `sdk-commands init`, which has no such option, reads the variable.
  - A step of a failed check never asks for an edit the build makes itself, for a file under
    `node_modules` to be edited, or for `extends` to be replaced.
- The scene CLI carries its compiler and runs it from a cache of the user's own, never from the
  scene's `node_modules` and never from a directory that another user could have made or can
  write (`src/private_cache.rs`). A
  build of the CLI takes the two npm packages of the compiler at the version and SHA-256 that
  `apps/dcl-scene-cli/typescript-release.lock` pins, and embeds them. A
  check unpacks the platform package of `typescript` once per user to
  `dcl-scene-cli/typescript/<version>-<hash>/` below the user's cache directory
  (`$XDG_CACHE_HOME`, `~/.cache`, `~/Library/Caches`, `%LOCALAPPDATA%`), in directories made
  owner-only. A file runs only when it is a plain file of
  this user with the mode it was written with and the SHA-256 the build recorded; otherwise it is
  written again, under a staging name and then renamed, so a name holds a whole file or the old
  one. A tree that passed is not hashed again until a file of it changes. A directory there that
  is a link, belongs to another user or can be written by others is not used, and neither is a
  cache directory that cannot be made or written (a container or a sandbox with no writable
  home): the check then unpacks into a fresh directory below the system's temp directory that
  the process makes for itself, owner-only and under a name nobody can tell in advance, through
  the same checks, says so in one line that names the directory it refused, and removes the
  directory when it ends, also when a signal stops it. That directory is checked on every call
  and never made again under its name: when it is gone, or is no longer this user's alone, the
  process makes another one. The cache directory itself is used only when it is this user's or
  root's and no one else can write it, unless it is sticky as the shared temp directory is:
  elsewhere another user could move the tree aside and put theirs in its place. Windows gives no
  owner or mode to read: there each directory must be a real directory, and the access list of
  `%LOCALAPPDATA%` is the protection.
- The three programs the CLI carries run from this cache: the compiler, and for `start` abgen
  and livekit-server (`dcl-scene-cli/abgen/<key>/`, `dcl-scene-cli/livekit/<key>/`). Two runs
  that fill one tree at once place the same whole files and do not wait for each other; a fill
  removes the staging files there that are more than an hour old, which a killed run left. A
  program the system refuses to start from the cache directory (one mounted `noexec`) is
  unpacked into the process's temporary directory and started from there, with one line. Just
  before a program starts, the directories from the cache directory down to it and its own file
  are looked at again, and a path that changed since the unpack is not started. A compiler that
  can be unpacked in neither place is an error, and no other copy runs in its place; for abgen
  and livekit-server it is one line, and the preview runs the program of that name on `PATH`
  in their place, or goes without asset bundles or voice. Every way out of the process, an
  error and a signal included, stops the programs it started and then removes the temporary
  directory, once no unpack is under way; nothing is unpacked there afterwards.
- `sdk-commands` starts the native compiler of the `@typescript/typescript-<platform>-<arch>`
  package, an optional dependency of `typescript`, and takes it only from the `node_modules`
  tree that holds its `typescript`. Without the package the build fails and names it: a scene
  has to be installed with optional dependencies.
- The three `init` templates of the scene CLI list no `typescript` in `package.json`: the check
  never runs a compiler the scene installs. `init` still writes the embedded version to
  `node_modules` for editors. After a package manager's install, the `typescript` there is the
  one the scene's dependencies ask for, unless the scene lists its own.
- A change TypeScript 7 asks of the scene's code is the creator's to make, from the compiler's
  own lines (`module X {}` is `TS1540`, which says what to write). For an import of an entry
  the installed `@dcl/sdk` does not have (`@dcl/sdk/server`), each tool names the cause in one
  line: the scene needs another SDK build.
- Both tools read the tsconfig chain before they bundle: `sdk-commands` in
  `src/logic/tsconfig.ts`, the scene CLI in `src/tsconfig.rs`, two implementations of the same
  rules, in the same words for a changed file (`tsconfig.json: updated for TypeScript 7 (...)`).
  The cases both tools handle the same way are the fixtures in
  `library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/`: an input scene, the expected
  file byte for byte, the edits reported, and the compiler options the type check gets. Each
  tool has a test that runs every case: `test/sdk-commands/logic/tsconfig.spec.ts` and
  `apps/dcl-scene-cli/tests/tsconfig_fixtures.rs`.
- The declarations of `@dcl/sdk` that name types of the `~system/*` modules keep
  `/// <reference types="@dcl/js-runtime" />` (`preserve="true"` in the sources: TypeScript 7
  no longer adds the line by itself). `test/sdk/packed-scene.spec.ts` builds a scene against
  the packed packages.
- Lint in the SDK workspace is oxlint (`library/js-sdk-toolchain/.oxlintrc.json`), since
  typescript-eslint does not load on TypeScript 7. Its rules read syntax only: the type-aware
  rule the workspace had, `@typescript-eslint/no-floating-promises`, is not enforced.
- The [SDK](2026-10-26-sdk-in-dcl-one.md)'s API Extractor report (`playground-assets.api.md`) is
  replaced by a declaration bundler, `library/js-sdk-toolchain/scripts/bundle-declarations.mts`. It
  gates the exported names and their release tags against the tracked
  `packages/@dcl/playground-assets/etc/playground-assets.names.txt`. A signature change is no
  longer shown in a tracked file. The bundler copies text and resolves no types, so the same
  command then runs the pinned `tsc --noEmit --strict --lib es2020` over the four rollups it wrote
  (`dist/index.bundled.d.ts`, `dist/beta.d.ts`, `dist/alpha.d.ts`, `dist/playground-assets.d.ts`),
  with the library a scene compiles with: a name the DOM also has does not hide a missing one.
  A rollup that names a declaration its release tag left out, as when a `@public` declaration
  names an `@alpha` one, fails the SDK build with the compiler's line. Nothing else in this tree
  reads the rollups, `dist/index.bundled.d.ts` included: they ship in the `dist` folder of
  `@dcl/playground-assets`, whose `types` is `dist/index.d.ts`.
- The movement and bridge scenes link the SDK in `library/js-sdk-toolchain` in place of a
  published one, so the Explorer build installs and builds the SDK first: `just _scene-sdk`,
  `apps/bevy-explorer/build-web.py` and the Explorer workflows. Their tsconfigs extend that SDK's
  `types/tsconfig.ecs7.json`, which is valid for TypeScript 7.

Named exceptions keep TypeScript 5, because they install a published SDK on purpose:

- `rendering/bevy-explorer/scene-runtime/rewrite-inputs/installs/7.21.1c`,
  `rewrite-inputs/installs/7.24.3` and `rewrite-inputs/installs/7.30.2c`, which
  `tools/build_rewrite_inputs.sh` uses to build scenes the way those published SDKs build them.
- `rendering/bevy-explorer/scene-runtime/scenes/js-scene`, an ordinary scene on a published SDK
  that the QuickJS guest runs.

## Consequences

- A workspace that moved builds with one compiler, 7.0.2, and every scene check of
  `sdk-commands` and the scene CLI runs that compiler.
- A creator with a scene made from the older templates edits nothing: the first build changes the
  scene's `tsconfig.json` and says so in one line. A build on a checkout that is never
  committed, as in CI, makes the same change on every run.
- A build writes to a source file of the scene when that file has a setting TypeScript 7
  rejects. A file the tool cannot write, or that is not the scene's own, is left as it is. So is
  every file with `--no-tsconfig-edit` or `DCL_NO_TSCONFIG_EDIT=1`, which each command that
  corrects takes (`init` reads the variable): no edit, no line, and the build reads the effective
  configuration.
- A scene whose own `tsconfig.json` had `baseUrl` gains a `"*"` entry in `paths`, also when no
  source file imports by a bare name.
- A scene whose `tsconfig.json` extends a file through a package's `exports` or `imports` gets
  no effective configuration: the compiler reads the scene's file and reports what TypeScript 7
  rejects in it.
- A scene on a published `@dcl/sdk` builds as it is, with `sdk-commands` newer than the SDK and
  with the scene CLI. On the field corpus the CLI builds 100 of 127 scenes on their registry
  `node_modules`, where it built 6. `sdk-commands` stops on each of the other 27 as well: 18 in
  the type check (2 of them on `module X {}`), 7 on an `@dcl/asset-packs` that imports
  `@dcl/sdk/text-codec` beside an `@dcl/sdk` without it, which the CLI reports with both versions,
  and 2 in the CLI's bundler: a scene whose sources reach outside its folder, and a
  `--customEntryPoint` scene, whose SDK chunk asks for a `~sdk/script-utils` that such a build
  does not write. None stops on an entry of `@dcl/sdk` that an SDK before 7.24 lacks, or on a
  type exported again without `type`: the bundler builds both.
- The compiler may read another file than the one the creator sees
  (`.dcl-cache/sdk-commands/tsconfig.json` or `.dcl-cache/tsconfig.json`), which the next build
  writes again. An error in a setting the creator wrote names the scene's `tsconfig.json` in each
  tool's output, without a line and column (those of the written file are not the scene's), with
  one line that says to change the setting there.
- Each tool leaves one file in the scene's `.dcl-cache/` for a scene whose chain needs it.
- A promise that is not awaited is not a lint error in the SDK workspace.
- An editor on TypeScript 7 still reports what the scene's file and the files it extends say:
  an old `@dcl/sdk` under `extends`, a `strict` that no file sets, a `node` left beside
  `module: commonjs`. The build is the reference until the scene moves to an SDK built from
  this tree.
- Code that used the compiler API no longer does: the SDK's declaration bundler reads syntax
  with the oxc parser, and the scene CLI's `scripts/refresh-environment-sdk.mjs` runs the pinned
  `tsc`.
- A reviewer sees a changed name or release tag in `playground-assets.names.txt`. A changed
  signature shows only in the source diff.
- A change to the SDK sources starts the Explorer scene builds, and an Explorer build on a clean
  checkout takes longer by the SDK's install and build.

## Follow-ups

These are open.

1. Three public scene templates still set `baseUrl`: `decentraland/sdk7-scene-template`,
   `decentraland/sdk7-code-ready-scene-template` and `decentraland/sdk-empty-scene-template`.
   `sdk-commands init` corrects the tsconfig of a template it downloads. The Creator Hub downloads
   `sdk-empty-scene-template` with its own code and does not, so the first build of a new Creator
   Hub scene corrects it. The Creator Hub's in-tree export template is fixed.
2. `sdk-commands` and the scene CLI share the fixtures, from two implementations, one in
   TypeScript and one in Rust. A rule added to one tool has to be added to the other, with a
   fixture case: what no case covers, nothing keeps in step. Neither tool handles other
   settings TypeScript 7 removed or does not know (`target: es5`, `outFile`, `charset`): the
   compiler reports them, and for one that a package's tsconfig sets and no setting overrides,
   the scene CLI can only name the package.
3. The SDK's API gate compares exported names and release tags. A change to a signature does
   not show in a tracked file.
4. The scene CLI's cache has no owner check on Windows, and old versions are not removed. On
   Windows a program the CLI stops is ended alone, with no job object: one that starts helper
   processes would leave them.
5. oxlint has a type-aware run that would enforce `no-floating-promises` again; the SDK
   workspace does not install it.
