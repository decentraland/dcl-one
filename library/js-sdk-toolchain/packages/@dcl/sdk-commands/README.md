# @dcl/sdk-commands

CLI tools for Decentraland scene development.

## Overview

This package provides command-line tools for creating, developing, and deploying Decentraland scenes. It includes commands for:

- Initializing new scene projects
- Starting a local development server
- Building scenes
- Testing and validating scenes
- Managing scene deployments

## Installation

```bash
npm install @dcl/sdk-commands
```

## Usage

The SDK commands are used via `npx` to run the version installed in your project:

### Create a New Scene

```bash
npx @dcl/sdk-commands init
```

### Start Development Server

```bash
npx @dcl/sdk-commands start
```

### Build Scene

```bash
npx @dcl/sdk-commands build
```

`build`, `start`, `deploy`, `pack-smart-wearable` and `code-to-composite` type-check the scene with the TypeScript 7 of this package, never the one the scene installed. A scene that built before keeps building, with nothing for its creator to do.

The compiler is the native binary of `@typescript/typescript-<platform>-<arch>`, an optional dependency of `typescript`: install the packages with optional dependencies on (no `--no-optional`, no `--omit=optional`). It is taken only from the `node_modules` tree that holds this package's `typescript`; when it is not there the build stops and names the missing package.

What the scene's own `tsconfig.json` sets is corrected in that file, because the creator's editor reads it, as `init` does for a new scene:

- `baseUrl`, `downlevelIteration` and `suppressExcessPropertyErrors` are deleted;
- each `paths` target starts with `./`, written the way `baseUrl` resolved it;
- where `baseUrl` goes, `"*": ["<its folder>/*"]` is always written to `paths` (a new `paths` when the file has none), so a bare import such as `src/utils` keeps resolving whatever the sources import; a `"*"` entry the file already has is kept as it is, and a `paths` the file sets to `null` gets the object with that entry in its place. A `baseUrl` that starts at a root (`/opt/lib`, `C:\lib`) gives targets written from that root, with `/`;
- `"moduleResolution": "node"` (also `node10` and `classic`) becomes `"bundler"` with `"resolvePackageJsonExports": false` and `"resolvePackageJsonImports": false`, which finds a file of a package by its path as `node` did, and is how the bundler has always resolved a scene on `classic`. This edit is made when `module` is an ES one (`esnext`, `es2020`, ...); with `commonjs` or no `module` the file is left alone, since the compilers before TypeScript 7 reject `bundler` there and an older SDK has to keep building the file.

Comments, trailing commas, indentation and line endings stay as they are. One line says that the file changed, for example `tsconfig.json: updated for TypeScript 7 (removed baseUrl; "x/*" is now "./x/*"; added "*": ["./*"] to paths)`. A file that needs no edit is not written, so a second run prints nothing. A file that cannot be written (read-only, a link to a file outside the scene's folder, a file under `node_modules`), or that was saved while the build made its edits, is left as it is and the build goes on; `DEBUG=1` prints why.

`--no-tsconfig-edit`, on each of those five commands, leaves the scene's `tsconfig.json` as it is: the file is not written and nothing is printed about it, and the build reads the same configuration as for a file that cannot be written. The environment variable `DCL_NO_TSCONFIG_EDIT=1` is the same option; `dcl-scene-cli` sets it for a scene's build script, so a build that script starts follows the option the creator gave. `init` has no such option and reads the variable: with it set, `init` leaves the `tsconfig.json` of the scene it makes as the template has it.

A `tsconfig.json`, or a file it extends, that is over 1 MiB, is not JSON with comments, is nested deeper than 64 objects and lists, or has a value of another type than the compiler takes (`"compilerOptions": []`, `"paths": []`) gets no edit: the compiler reads the scene's file and reports on it. So it does when an `extends` value is one that only a package's `exports` or `imports` resolve: the build finds an extended file by its path, or as a package in `node_modules` (a file, the `tsconfig` of its `package.json`, its `tsconfig.json`), and leaves the rest to the compiler. `DEBUG=1` prints why. The cases, which `dcl-scene-cli` follows too, are in [`test/fixtures/tsconfig-typescript-7`](../../../test/fixtures/tsconfig-typescript-7/README.md).

What a file the scene extends sets is never answered with a line in the scene's file. Every published `@dcl/sdk` up to 7.35 sets `"moduleResolution": "node"`, `downlevelIteration` and `suppressExcessPropertyErrors` in `types/tsconfig.ecs7.json`; a scene on one of them builds as it is, and nothing is printed. For that, the type checker and the bundler read `.dcl-cache/sdk-commands/tsconfig.json`, which the build writes when the scene's own file is not enough: every setting of the scene's file and of the files it extends in one object, with absolute paths, where

- the options TypeScript 7 removed or does not know are left out;
- `"moduleResolution": "node"` is `"bundler"` with the two `resolvePackageJson...` settings `false`;
- `strict` is `false` when no file sets it (TypeScript 7 turned its default on);
- `paths` targets point where they did with `baseUrl`, and `"*"` stands for the names `baseUrl` resolved.

When none of this applies the compiler reads the scene's `tsconfig.json` itself. The written file is in the scene's `.dcl-cache/` folder, which has a `.gitignore` of its own and is never deployed; the build never makes `node_modules`, so a scene whose packages are installed in a folder above it gets the same file. `start` always uses the written file, and writes it again before a rebuild and when a `tsconfig*.json` of the scene changes; when the settings of a saved file do not reach the running build (the file does not read, or the build started on one that did not), one line says so, and to start the command again if it stays.

A setting that neither edit covers (`"target": "es5"`, `outFile`, `"module": "amd"`, `"esModuleInterop": false`) is the compiler's to report. Its lines name the scene's `tsconfig.json`, not the written file, and carry no line and column, since those of the written file are not the scene's; one line after them says to change the settings there:

```
tsconfig.json: error TS5108: Option 'target=ES5' has been removed. Please remove it from your configuration.
tsconfig.json: TypeScript 7 does not accept these settings. Change them in tsconfig.json: the build reads its settings from that file on every run.
```

Type errors are printed once, as the compiler reports them. An import of an entry the installed `@dcl/sdk` does not have, such as `@dcl/sdk/server`, gets one line that names the cause: the scene was written for another SDK build and needs that one.

### Deploy Scene

```bash
npx @dcl/sdk-commands deploy
```

Large scenes upload in batches when the target server supports it. While deploying, the linker server exposes the deployment at `/api/deploy`: `GET` returns its state (JSON, or server-sent events with `Accept: text/event-stream`) and `DELETE` cancels it. Cancelling needs the `X-Deploy-Token` header, set with `--deploy-token <token>` (16+ characters) or random per run; the browser gets it in the linker URL fragment (`/#token=...`).

### Export Static Content

```bash
npx @dcl/sdk-commands export-static
```

### Pack Smart Wearable

```bash
npx @dcl/sdk-commands pack-smart-wearable
```

## Development

### Building the Package

```bash
# Build all packages in the monorepo
make build
```

### Testing

```bash
# Run all tests in the monorepo
make test

# Run tests for a specific file
make test FILES="--watch packages/@dcl/sdk-commands/src/path/to/test.spec.ts"
```

### Development Commands

For local development:

```bash
# Clean all build artifacts and reinstall dependencies
make clean && make install

# Format and fix linting issues
make lint-fix

# Update dependencies across packages
make sync-deps
```

## Documentation

For detailed documentation on using the CLI tools, visit:

- [CLI Documentation](https://docs.decentraland.org/creator/development-guide/sdk7/cli/)
