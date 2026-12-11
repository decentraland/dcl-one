// this file is tested extensively to build scenes in the `make test` command
// but since it runs outiside the testing harness, coverage is not collected

import type { Scene } from '@dcl/schemas'
import child_process from 'child_process'
import esbuild from 'esbuild'
import { future } from './future'
import { globSync } from 'fs'
import fs from 'fs'
import path from 'path'
import { StringDecoder } from 'string_decoder'
import { pathToFileURL } from 'url'
import i18next from 'i18next'

import type { CliComponents } from '../components'
import { colors } from '../components/log'
import { printProgressInfo, printProgressStep, printWarning } from './beautiful-logs'
import { CliError } from './error'
import { getAllComposites, type Script } from './composite'
import { isEditorScene } from './project-validations'
import { watch } from 'chokidar'
import { debounce } from './debounce'
import { prepareTsconfig } from './tsconfig'

export type BundleComponents = Pick<CliComponents, 'logger' | 'fs'>

export type SceneJson = {
  main: string
  runtimeVersion: string
}

export type CompileOptions = {
  production: boolean
  watch: boolean

  // build a single .ts file
  single?: string

  // build a project folder
  workingDirectory: string

  // emit typescript declarations
  emitDeclaration: boolean

  ignoreComposite: boolean
  customEntryPoint: boolean

  // leave the scene's tsconfig.json as it is: no edit, no line about it
  noTsconfigEdit?: boolean
}

const MAX_STEP = 2

/**
 * Generate the entry-point code for a given original entry-point
 * @param entrypointPath - file to be imported as original entry point
 * @param forceCustomExport
 * @returns the Typescript code
 */

/**
 * Converts a file path to a safe JavaScript module path string.
 * Normalizes to Unix-style forward slashes and escapes special characters.
 */
function toSafeModulePath(filePath: string): string {
  const unixPath = filePath.replace(/\\/g, '/')
  return JSON.stringify(unixPath)
}

function getEntrypointCode(entrypointPath: string, forceCustomExport: boolean) {
  const safeEntrypointPath = toSafeModulePath(entrypointPath)
  if (forceCustomExport) return `;"use strict";export * from ${safeEntrypointPath}`

  return `// BEGIN AUTO GENERATED CODE "~sdk/scene-entrypoint"
"use strict";
import * as entrypoint from ${safeEntrypointPath}
import { engine, NetworkEntity } from '@dcl/sdk/ecs'
import * as sdk from '@dcl/sdk'
import { compositeProvider } from '@dcl/sdk/composite-provider'
import { compositeFromLoader } from '~sdk/all-composites'
import { _initializeScripts, _initializeAssetPacks } from '~sdk/script-utils'

_initializeAssetPacks()

if ((entrypoint as any).main !== undefined) {
  function _INTERNAL_startup_system() {
    try {
      // initialize and run all scripts
      _initializeScripts(engine)

      const maybePromise = (entrypoint as any).main()
      if (maybePromise && typeof maybePromise === 'object' && typeof (maybePromise as unknown as Promise<unknown>).then === 'function') {
        maybePromise.catch(console.error)
      }
    } catch (e) {
     console.error(e)
    } finally {
      engine.removeSystem(_INTERNAL_startup_system)
    }
  }
  engine.addSystem(_INTERNAL_startup_system, Infinity)
}

export * from '@dcl/sdk'
export * from ${safeEntrypointPath}
export * from '~sdk/script-utils'
`
}

export async function bundleProject(components: BundleComponents, options: CompileOptions, sceneJson: Scene) {
  const tsconfig = path.join(options.workingDirectory, 'tsconfig.json')
  /* istanbul ignore if */
  if (!options.single && !sceneJson.main) {
    throw new CliError('BUNDLE_SCENE_MAIN_REQUIRED', i18next.t('errors.bundle.scene_main_required'))
  }

  /* istanbul ignore if */
  if ((sceneJson as any).runtimeVersion !== '7') {
    throw new CliError(
      'BUNDLE_SCENE_RUNTIME_VERSION_REQUIRED',
      i18next.t('errors.bundle.scene_runtime_version_required')
    )
  }

  /* istanbul ignore if */
  if (!(await components.fs.fileExists(tsconfig))) {
    throw new CliError('BUNDLE_TSCONFIG_REQUIRED', i18next.t('errors.bundle.tsconfig_required', { tsconfig }))
  }

  // the type checker is always this package's TypeScript 7: what the scene's own tsconfig.json sets is edited to
  // what it accepts, and what the files it extends set is left out of the configuration the build reads
  const { config } = await prepareTsconfig(components, tsconfig, {
    project: options.workingDirectory,
    always: options.watch,
    edit: !options.noTsconfigEdit
  })

  const entrypointSource = options.single || 'src/index.ts'
  const entrypoints = globSync(entrypointSource, { cwd: options.workingDirectory }).map((entry) =>
    path.resolve(options.workingDirectory, entry)
  )

  /* istanbul ignore if */
  if (!entrypoints.length)
    throw new CliError('BUNDLE_NO_INPUT_FILES', i18next.t('errors.bundle.no_input_files', { entrypointSource }))

  // const output = !options.single ? sceneJson.main : options.single.replace(/\.ts$/, '.js')
  // const outfile = path.join(options.workingDirectory, output)
  const inputs: { entrypoint: string; outputFile: string }[] = options.single
    ? entrypoints.map((entrypoint) => ({ entrypoint, outputFile: entrypoint.replace(/\.ts$/, '.js') }))
    : [{ entrypoint: entrypoints[0], outputFile: sceneJson.main }]

  for (const input of inputs) {
    await bundleSingleProject(components, {
      ...options,
      tsconfig,
      config,
      ...input
    })
  }

  return { sceneJson, inputs }
}

type SingleProjectOptions = CompileOptions & {
  // the scene's own tsconfig.json, and the file that the type checker and the bundler read (see prepareTsconfig)
  tsconfig: string
  config: string
  entrypoint: string
  outputFile: string
}

export async function bundleSingleProject(components: BundleComponents, options: SingleProjectOptions) {
  printProgressStep(components.logger, `Bundling file ${colors.bold(options.entrypoint)}`, 1, MAX_STEP)

  // Pre-compute composite data so we can inject maxCompositeEntity via esbuild define.
  // This must happen before the esbuild context is created because the define values
  // are baked into the engine at compile time (the entity counter initializer reads it)
  let maxCompositeEntity = 0
  if (!options.ignoreComposite) {
    const composites = await getAllComposites(components, options.workingDirectory)
    maxCompositeEntity = composites.maxCompositeEntity
  }

  const sdkPackagePath = (() => {
    try {
      // First try to resolve from project's node_modules
      return path.dirname(require.resolve('@dcl/sdk/package.json', { paths: [options.workingDirectory] }))
    } catch {
      // Fallback to workspace @dcl/sdk
      return path.dirname(require.resolve('@dcl/sdk/package.json', { paths: [__dirname] }))
    }
  })()
  const context = await esbuild.context({
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    preserveSymlinks: false,
    outfile: options.outputFile,
    allowOverwrite: false,
    // rebuildToDisk writes the files
    write: false,
    sourcemap: options.production ? false : 'inline',
    minify: options.production,
    minifyIdentifiers: options.production,
    minifySyntax: options.production,
    minifyWhitespace: options.production,
    treeShaking: true,
    metafile: true,
    absWorkingDir: options.workingDirectory,
    target: 'es2020',
    external: ['~system/*', '@dcl/inspector', '@dcl/inspector/*' /* ban importing the inspector from the SDK */],
    alias: {
      // Ensure React is always resolved to the same module to prevent duplication
      react: (() => {
        try {
          // First try to resolve from project's node_modules
          return require.resolve('react', { paths: [options.workingDirectory] })
        } catch {
          try {
            // Fallback to SDK's React dependency
            return require.resolve('react', { paths: [path.join(__dirname, '../../../@dcl/sdk')] })
          } catch {
            // Final fallback to bundled React
            return require.resolve('react')
          }
        }
      })(),
      // Ensure @dcl/sdk is always resolved to workspace version to prevent version conflicts
      '@dcl/sdk': sdkPackagePath,
      // Resolve ecs from sdk dependencies (nested in @dcl/sdk)
      '@dcl/ecs': (() => {
        try {
          // First try to resolve from project's @dcl/sdk node_modules
          return path.dirname(require.resolve('@dcl/ecs/package.json', { paths: [sdkPackagePath] }))
        } catch {
          try {
            // Fallback: try to resolve from project's node_modules
            return path.dirname(require.resolve('@dcl/ecs/package.json', { paths: [options.workingDirectory] }))
          } catch {
            // Last resort: try resolving from current directory
            return path.dirname(require.resolve('@dcl/ecs/package.json', { paths: [__dirname] }))
          }
        }
      })(),
      // Resolve asset-packs from the scene's own node_modules (if the user explicitly installed it),
      // otherwise fall back to the version bundled inside @dcl/inspector.
      // NOTE: We use a direct path check (fs.existsSync) instead of require.resolve here because
      // require.resolve walks UP the directory tree from workingDirectory, which would incorrectly
      // pick up @dcl/asset-packs installed next to the scene (e.g. at a monorepo root) rather
      // than the one the user intentionally installed inside the scene.
      '@dcl/asset-packs': (() => {
        const sceneOwnAssetPacks = path.join(
          options.workingDirectory,
          'node_modules',
          '@dcl',
          'asset-packs',
          'package.json'
        )
        if (fs.existsSync(sceneOwnAssetPacks)) {
          return path.dirname(sceneOwnAssetPacks)
        }
        try {
          // Fallback: resolve from @dcl/inspector's node_modules
          const inspectorPath = require.resolve('@dcl/inspector/package.json', { paths: [__dirname] })
          return path.dirname(
            require.resolve('@dcl/asset-packs/package.json', { paths: [path.dirname(inspectorPath)] })
          )
        } catch {
          // Last resort: try resolving from current directory
          return path.dirname(require.resolve('@dcl/asset-packs/package.json', { paths: [__dirname] }))
        }
      })()
    },
    // convert filesystem paths into file:// to enable VSCode debugger
    sourceRoot: options.production ? 'dcl:///' : pathToFileURL(path.dirname(options.outputFile)).toString(),
    define: {
      document: 'undefined',
      window: 'undefined',
      DEBUG: options.production ? 'false' : 'true',
      'globalThis.DEBUG': options.production ? 'false' : 'true',
      'process.env.NODE_ENV': JSON.stringify(options.production ? 'production' : 'development'),
      DCL_MAX_COMPOSITE_ENTITY: String(maxCompositeEntity)
    },
    tsconfig: options.config,
    supported: {
      'import-assertions': false,
      'import-meta': false,
      'dynamic-import': false,
      hashbang: false
    },
    logOverride: {
      'import-is-undefined': 'silent'
    },
    plugins: [compositeLoader(components, options)],
    stdin: {
      contents: getEntrypointCode(options.entrypoint, options.customEntryPoint),
      resolveDir: path.dirname(options.entrypoint),
      sourcefile: path.basename(options.entrypoint) + '.entry-point.ts',
      loader: 'ts'
    }
  })

  /* istanbul ignore if */
  if (options.watch) {
    // Instead of using esbuild's watch, we create our own watcher
    const root = path.resolve(options.workingDirectory)
    const outputFile = path.resolve(options.outputFile)
    const watcher = watch(root, {
      ignored: bundleWatchIgnored(root, outputFile),
      ignoreInitial: true
    })

    const debouncedRebuild = debounce(async () => {
      try {
        await refreshTsconfig(components, options)
        await rebuildToDisk(context)
        printProgressInfo(components.logger, `Bundle saved ${colors.bold(options.outputFile)}`)
      } catch (err: any) {
        /* istanbul ignore next */
        components.logger.error(rebuildFailure(err, options.workingDirectory))
      }
    }, 100)

    watcher.on('all', async (event, filePath) => {
      // Rebuild for TypeScript, JavaScript, and composite files, and for the tsconfig files of the scene
      if (/\.(ts|tsx|js|jsx|composite)$/.test(filePath) || /^tsconfig\b.*\.json$/.test(path.basename(filePath))) {
        printProgressInfo(components.logger, `File ${filePath} changed, rebuilding...`)
        debouncedRebuild()
      }
    })

    // Do initial build. A build error must not kill the process in watch mode:
    // the watcher above is already running and the preview server can still
    // start, so report the error and recover on the next file save — the same
    // contract as a failed re-build. Throwing here left `sdk-commands start`
    // dead when a scene was opened with a pre-existing syntax error, with no
    // watcher alive to pick up the fix.
    try {
      await rebuildToDisk(context)
      printProgressInfo(components.logger, `Bundle saved ${colors.bold(options.outputFile)}`)
    } catch (err: any) {
      /* istanbul ignore next */
      components.logger.error(rebuildFailure(err, options.workingDirectory))
    }
    printProgressInfo(components.logger, `The compiler is watching for changes`)
  } else {
    try {
      await rebuildToDisk(context)
      printProgressInfo(components.logger, `Bundle saved ${colors.bold(options.outputFile)}`)
    } catch (err: any) {
      /* istanbul ignore next */
      throw new CliError('BUNDLE_REBUILD_FAILED', rebuildFailure(err, options.workingDirectory))
    }
    await context.dispose()
  }

  /* istanbul ignore next */
  if (options.watch) printProgressInfo(components.logger, `The compiler is watching for changes`)

  await runTypeChecker(components, options)
}

/**
 * What a build that watches does with the scene's tsconfig.json before each rebuild: the file is corrected as on
 * the first build, and the file that the compiler and the bundler read is written again. A corrected file gets no
 * second write. The compiler and the bundler read one file from the start of the command to its end. When the
 * file to read is now another one (the saved tsconfig.json or a file it extends does not read, the written file
 * cannot be written, or the chain that did not read at the start reads now), they go on with the settings they
 * had: that is said as an error, since neither of them reports a file it was not given.
 */
export async function refreshTsconfig(
  components: BundleComponents,
  options: Pick<SingleProjectOptions, 'tsconfig' | 'config' | 'workingDirectory' | 'noTsconfigEdit'>
) {
  const { tsconfig, workingDirectory } = options
  const { config } = await prepareTsconfig(components, tsconfig, {
    project: workingDirectory,
    always: true,
    edit: !options.noTsconfigEdit
  })
  if (config !== options.config) {
    const file = path.relative(workingDirectory, tsconfig).split(path.sep).join('/')
    components.logger.error(i18next.t('tsconfig.watch_stale', { file }))
  }
  return config
}

/**
 * Runs a build of a context that has `write: false`, and writes its files. A build that fails throws before it
 * writes, so the files of the last build that passed stay. When esbuild writes the files, a rebuild that fails
 * deletes them, and the preview would lose the scene until the next build that passes. A file that holds the same
 * bytes stays as it is, as with esbuild, so the preview does not reload for a build that changed nothing.
 */
export async function rebuildToDisk(context: esbuild.BuildContext<{ write: false }>) {
  const { outputFiles } = await context.rebuild()
  for (const file of outputFiles) {
    const current = await fs.promises.readFile(file.path).catch(() => undefined)
    if (current?.equals(file.contents)) continue
    await fs.promises.mkdir(path.dirname(file.path), { recursive: true })
    await fs.promises.writeFile(file.path, file.contents)
  }
}

/**
 * What to say for a build that esbuild could not make. esbuild has printed each error with its file and line.
 * An import of an entry of `@dcl/sdk` that the installed package does not have, such as `@dcl/sdk/server`, is a
 * scene written for another line of the SDK: one line names that cause, since no edit to the scene corrects it.
 * It is said here because the build of such a scene fails at this step with any compiler, and esbuild's own line
 * reads as a missing file of the scene.
 */
export function rebuildFailure(error: unknown, workingDirectory: string): string {
  const entries = new Set<string>()
  // the errors of esbuild, when the failure is a build of its own
  const reported = typeof error === 'object' && error !== null ? (error as { errors?: unknown }).errors : undefined
  for (const each of Array.isArray(reported) ? reported : []) {
    const text: unknown = typeof each === 'object' && each !== null ? (each as { text?: unknown }).text : undefined
    const entry = /^Could not resolve "(?:[^"]*[\\/])?@dcl[\\/]sdk[\\/]([^"]+)"/.exec(
      typeof text === 'string' ? text : ''
    )?.[1]
    if (entry) entries.add(entry.replace(/\\/g, '/'))
  }
  if (!entries.size) return i18next.t('errors.bundle.rebuild_failed', { error: String(error) })
  let version = ''
  try {
    version = JSON.parse(
      fs.readFileSync(require.resolve('@dcl/sdk/package.json', { paths: [workingDirectory] }), 'utf-8')
    ).version
  } catch {}
  return [...entries]
    .map((entry) => i18next.t('errors.bundle.sdk_entry_missing', { entry, version }).replace(/\s+/g, ' '))
    .join('\n')
}

const ANSI = /\x1b\[[0-9;]*m/g
// the place the compiler gives after a file: `(line,column)`, `:line:column` or `:line`
const PLACE = /^(?:\(\d+,\d+\)|:\d+(?::\d+)?)/
// the line that ends the diagnostics of one check
const SUMMARY = /\bFound \d+ errors?\b/
// a character of a file name: a name between two of them is a part of a longer one
const IN_NAME = /[\w\-/\\]/

/**
 * A line of the type checker with the scene's own tsconfig.json wherever it names the configuration this tool
 * wrote for it, which the next build writes again: at the start of a diagnostic, in the summary of the errors
 * and in a message that quotes the file. The place in the written file goes with its name: the line and column
 * of that file are not those of the scene's. Nothing when the line does not name the written file.
 */
export function settingDiagnostic(
  line: string,
  options: Pick<SingleProjectOptions, 'tsconfig' | 'config' | 'workingDirectory'>
): string | undefined {
  if (options.config === options.tsconfig) return
  const posix = (file: string) => file.split(path.sep).join('/')
  const written = path.relative(options.workingDirectory, options.config)
  const own = posix(path.relative(options.workingDirectory, options.tsconfig))
  // the absolute path first: it has the relative one at its end
  const names: [string, string][] = [
    [options.config, options.tsconfig],
    [posix(options.config), posix(options.tsconfig)],
    [written, own],
    [posix(written), own]
  ]
  const clean = line.replace(ANSI, '')
  // the name is whole: no character of a name before it, and none after it, nor an extension
  const whole = (at: number, name: string) => {
    const [before, after] = [clean[at - 1] ?? '', clean.slice(at + name.length, at + name.length + 2)]
    return !IN_NAME.test(before) && before !== '.' && !IN_NAME.test(after[0] ?? '') && !/^\.\w/.test(after)
  }
  let [text, at, found] = ['', 0, false]
  while (at < clean.length) {
    const name = names.find(([each]) => clean.startsWith(each, at) && whole(at, each))
    if (!name) {
      text += clean[at++]
      continue
    }
    found = true
    at += name[0].length
    at += PLACE.exec(clean.slice(at))?.[0].length ?? 0
    text += name[1]
  }
  return found ? text : undefined
}

/**
 * The native compiler of this package's TypeScript 7, to start by itself: the process that is started is the
 * compiler, so stopping it stops the type check on every Node and every system. It is the `lib/tsc` of the
 * package of this platform, an optional dependency of `typescript`, and it is taken only from the `node_modules`
 * tree that holds `typescript`: the folders from the package up to the first `node_modules` of its path. A
 * `node_modules` of a folder above that tree is not this installation's, and nothing is started from it. Without
 * the package there is no compiler to start: the error names the package to install.
 */
export function typeCheckerCommand(typescript = path.dirname(require.resolve('typescript/package.json'))): string {
  const platform = `@typescript/typescript-${process.platform}-${process.arch}`
  const parts = typescript.split(path.sep)
  const tree = parts.indexOf('node_modules')
  // without a `node_modules` in its path, the package's own folder is the tree
  const top = tree === -1 ? typescript : parts.slice(0, tree + 1).join(path.sep)
  for (let folder = typescript; ; folder = path.dirname(folder)) {
    const modules = path.basename(folder) === 'node_modules' ? folder : path.join(folder, 'node_modules')
    let native = path.join(modules, platform, 'lib', 'tsc')
    if (process.platform === 'win32') native = `${native.length >= 244 ? '\\\\?\\' : ''}${native}.exe`
    if (fs.existsSync(native)) return native
    if (folder === top || path.dirname(folder) === folder) break
  }
  throw new CliError('BUNDLE_TYPE_CHECKER_MISSING', i18next.t('errors.bundle.type_checker_missing', { platform }))
}

/**
 * The output of a process as lines, each given to `line` once, with its line end, as soon as it is whole. The
 * bytes of a character may come in two chunks: they are decoded when the last one is there. `end` gives what is
 * left without a line end.
 */
export function outputLines(line: (text: string) => void) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  const take = (text: string) => {
    const all = pending + text
    const end = all.lastIndexOf('\n') + 1
    for (const each of all.slice(0, end).split(/(?<=\n)/)) if (each) line(each)
    pending = all.slice(end)
  }
  return {
    write: (data: Buffer) => take(decoder.write(data)),
    end: () => {
      take(decoder.end())
      if (pending) line(pending)
      pending = ''
    }
  }
}

/**
 * What the build prints of the type checker's output, given as it comes (`write`, then `end`): each line once.
 * The lines about the written configuration name the scene's tsconfig.json (see settingDiagnostic), and one line
 * says what to do, once for a check: before the compiler's summary of the errors, which ends the check of a
 * compiler that watches, or at the end of the output.
 */
export function typeCheckerOutput(
  options: Pick<SingleProjectOptions, 'tsconfig' | 'config' | 'workingDirectory'>,
  print: (text: string) => void
) {
  const file = path.relative(options.workingDirectory, options.tsconfig).split(path.sep).join('/')
  let settings = false
  const settingsAdvice = () => {
    if (!settings) return
    settings = false
    print(`${i18next.t('errors.bundle.tsconfig_setting', { file })}\n`)
  }
  const output = outputLines((line) => {
    const setting = settingDiagnostic(line, options)
    // a diagnostic of the written configuration starts with the file; the summary names it further on
    if (setting?.startsWith(file)) settings = true
    else if (SUMMARY.test(line.replace(ANSI, ''))) settingsAdvice()
    print(setting ?? line)
  })
  return {
    write: output.write,
    end: () => {
      output.end()
      settingsAdvice()
    }
  }
}

function runTypeChecker(components: BundleComponents, options: SingleProjectOptions) {
  const args = [
    '-p',
    path.relative(options.workingDirectory, options.config) || 'tsconfig.json',
    '--preserveWatchOutput',
    options.emitDeclaration ? '--emitDeclarationOnly' : '--noEmit'
  ]

  /* istanbul ignore if */
  if (options.watch) args.push('--watch')

  printProgressStep(components.logger, `Running type checker`, 2, MAX_STEP)
  const ts = child_process.spawn(typeCheckerCommand(), args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    cwd: options.workingDirectory
  })
  const typeCheckerFuture = future<number>()

  const output = typeCheckerOutput(options, (text) => process.stdout.write(text))
  ts.stdout?.on('data', output.write)
  ts.stderr?.pipe(process.stderr)

  const cleanup = () => {
    if (!ts.killed) ts.kill('SIGTERM')
  }
  const detachCleanup = () => {
    process.off('SIGTERM', cleanup)
    process.off('SIGINT', cleanup)
    process.off('exit', cleanup)
  }

  process.on('SIGTERM', cleanup)
  process.on('SIGINT', cleanup)
  process.on('exit', cleanup)

  ts.on('error', (error) => {
    detachCleanup()
    if (options.watch) {
      components.logger.error(String(error))
    }
    typeCheckerFuture.reject(new CliError('BUNDLE_TYPE_CHECKER_FAILED', String(error)))
  })

  ts.on('close', (code) => {
    // Remove listeners after process exits to prevent memory leaks
    detachCleanup()
    output.end()

    /* istanbul ignore else */
    if (code === 0) {
      printProgressInfo(components.logger, `Type checking completed without errors`)
      typeCheckerFuture.resolve(code)
    } else {
      // the errors are on the screen already: the failure does not repeat them
      typeCheckerFuture.reject(
        new CliError('BUNDLE_TYPE_CHECKER_FAILED', i18next.t('errors.bundle.type_checker_failed', { code }))
      )
    }
  })

  /* istanbul ignore if */
  if (options.watch) {
    typeCheckerFuture.resolve(-1)
  }

  return typeCheckerFuture
}

export function compositeLoader(components: BundleComponents, options: SingleProjectOptions): esbuild.Plugin {
  let shouldReload = true
  let compositeData: Awaited<ReturnType<typeof getAllComposites>> | null = null

  return {
    name: 'composite-loader',
    setup(build) {
      build.onStart(() => {
        shouldReload = true
        compositeData = null
      })

      // Handle composites virtual module
      build.onResolve({ filter: /~sdk\/all-composites/ }, (_args) => {
        return {
          namespace: 'sdk-composite',
          path: 'all-composites'
        }
      })

      build.onLoad({ filter: /.*/, namespace: 'sdk-composite' }, async (_) => {
        // Load compositeData if not already loaded
        if (shouldReload && !compositeData) {
          if (!options.ignoreComposite) {
            compositeData = await getAllComposites(
              components,
              // we pass the build.initialOptions.absWorkingDir to build projects with multiple roots at once
              build.initialOptions.absWorkingDir ?? options.workingDirectory
            )

            if (compositeData.withErrors) {
              printWarning(
                components.logger,
                'Some composites are not included because of errors while compiling them. There can be unexpected behavior in the scene, check the errors and try to fix them.'
              )
            }
          }
          shouldReload = false
        }

        const contents = compositeData
          ? `export const compositeFromLoader = {${compositeData.compositeLines.join(',')}}`
          : `export const compositeFromLoader = {}`
        const watchFiles = compositeData?.watchFiles || []

        return {
          loader: 'js',
          contents,
          watchFiles
        }
      })

      // Handle scripts virtual module
      build.onResolve({ filter: /~sdk\/script-utils/ }, (_args) => {
        return {
          namespace: 'sdk-scripts',
          path: 'script-utils'
        }
      })

      build.onLoad({ filter: /.*/, namespace: 'sdk-scripts' }, async (_) => {
        // ensure compositeData is loaded (in case scripts are imported before composites)
        if (!compositeData && !options.ignoreComposite) {
          compositeData = await getAllComposites(
            components,
            build.initialOptions.absWorkingDir ?? options.workingDirectory
          )
        }

        const { contents, watchFiles } = await generateInitializeScriptsModule(
          components,
          options.workingDirectory,
          compositeData,
          { editorScene: await isEditorScene(components, options.workingDirectory) }
        )

        return {
          loader: 'ts',
          contents,
          watchFiles,
          resolveDir: options.workingDirectory
        }
      })
    }
  }
}

/**
 * Generates a sanitized import name for a script path.
 * Example: "src/scripts/my-script.ts" -> "script_src_scripts_my_script"
 */
export function getScriptImportName(scriptPath: string): string {
  return (
    'script_' +
    scriptPath
      .replace(/\.tsx?$/, '') // remove .ts or .tsx
      .replace(/[^a-zA-Z0-9]/g, '_') // sanitize
  )
}

interface ScriptCollectionResult {
  runtimeImports: string
  typeImports: string
  scriptTypes: string
  scriptsArray: string
  watchFiles: string[]
}

/**
 * Collects and formats all script data for code generation
 */
function collectScriptData(
  compositeData: { scripts: Map<string, Script[]>; [key: string]: any },
  workingDirectory: string
): ScriptCollectionResult {
  const runtimeImports: string[] = []
  const typeImports: string[] = []
  const scriptTypes: string[] = []
  const scriptsArray: string[] = []
  const watchFiles: string[] = []

  for (const [scriptPath, scriptInstances] of compositeData.scripts.entries()) {
    const importName = getScriptImportName(scriptPath)
    const absolutePath = path.join(workingDirectory, scriptPath)

    // For the virtual module runtime
    runtimeImports.push(`import * as ${importName} from ${toSafeModulePath('./' + scriptPath)}`)

    // For .d.ts file using import() type syntax (works in ambient modules)
    typeImports.push(`  type ${importName} = typeof import(${toSafeModulePath(absolutePath)})`)

    // Add to ScriptRegistry interface
    scriptTypes.push(`  ${toSafeModulePath(scriptPath)}: ExtractScriptType<${importName}>`)

    // Add each script instance to the array
    for (const script of scriptInstances) {
      scriptsArray.push(`  { ...${JSON.stringify(script)}, module: ${importName} }`)
    }

    watchFiles.push(absolutePath)
  }

  return {
    runtimeImports: runtimeImports.join('\n'),
    typeImports: typeImports.join('\n'),
    scriptTypes: `interface ScriptRegistry {\n${scriptTypes.join(',\n')}\n}`,
    scriptsArray: `[\n${scriptsArray.join(',\n')}\n]`,
    watchFiles
  }
}

/**
 * Reads the runtime script TypeScript source for inlining as ESM
 */
async function prepareRuntimeCode(fs: BundleComponents['fs']): Promise<string> {
  const runtimeCodePath = path.join(__dirname, 'runtime-script.ts')
  const runtimeCode = await fs.readFile(runtimeCodePath, 'utf-8')

  // fix nested asset-packs path (importing from @dcl/inspector is banned in scene bundles, @dcl/asset-packs is not)
  return runtimeCode.replace(/@dcl\/inspector\/node_modules\/@dcl\/asset-packs/g, '@dcl/asset-packs')
}

/**
 * Generates the TypeScript declaration for the ~sdk/script-utils module
 */
async function generateScriptModuleDeclaration(
  components: BundleComponents,
  typeImports: string,
  scriptTypes: string
): Promise<string> {
  const templatePath = path.join(__dirname, 'script-module.d.ts.template')
  const template = await components.fs.readFile(templatePath, 'utf-8')

  return template.replace('__TYPE_IMPORTS__', typeImports).replace('__SCRIPT_TYPES__', scriptTypes)
}

/**
 * Updates the sdk.d.ts file with script type declarations
 */
async function updateSdkTypeDeclarations(
  components: BundleComponents,
  workingDirectory: string,
  typeImports: string,
  scriptTypes: string,
  scriptCount: number
): Promise<void> {
  try {
    const jsRuntimePath = require.resolve('@dcl/js-runtime/sdk.d.ts', { paths: [workingDirectory] })
    let existingSdkDts = await components.fs.readFile(jsRuntimePath, 'utf-8')

    // remove any existing ~sdk/script-utils module declaration
    existingSdkDts = existingSdkDts
      .replace(/\/\/ @internal[\s]*\ndeclare module '~sdk\/script-utils'[\s\S]*?(?=\n\/\/|$)/, '')
      .trim()

    // generate and append the new module declaration
    const scriptModuleDeclaration = await generateScriptModuleDeclaration(components, typeImports, scriptTypes)
    const updatedSdkDts = existingSdkDts + '\n' + scriptModuleDeclaration

    await components.fs.writeFile(jsRuntimePath, updatedSdkDts)
    components.logger.info(`✓ Updated sdk.d.ts with ${scriptCount} script type(s) at: ${jsRuntimePath}`)
  } catch (err: any) {
    components.logger.error('⚠ Could not update sdk.d.ts with script types:', err)
  }
}

/**
 * Minimal '~sdk/script-utils' for scenes with no scripts: same export surface,
 * empty-registry semantics, no embedded script runtime (skips the
 * @dcl/asset-packs payload and its glue).
 */
function generateScriptStubModuleContent(): string {
  return `
${ASSET_PACKS_NOOP}
export function _initializeScripts(_engine) {}

export function getScriptInstance(_entity, _scriptPath) {
  return null
}

export function getScriptInstancesByPath(_scriptPath) {
  return []
}

export function getAllScriptInstances(_entity) {
  return []
}

export function callScriptMethod(entity, scriptPath, methodName, ..._args) {
  console.error(\`Method \${methodName} not found on script \${scriptPath} for entity \${entity}\`)
  return undefined
}
`
}

const ASSET_PACKS_BOOT = `
import { engine } from '@dcl/sdk/ecs'
import { syncEntity } from '@dcl/sdk/network'
import players from '@dcl/sdk/players'
import { initAssetPacks } from '@dcl/asset-packs/dist/scene-entrypoint'
export function _initializeAssetPacks() {
  initAssetPacks(engine, { syncEntity }, players)
}
`

const ASSET_PACKS_NOOP = 'export function _initializeAssetPacks() {}'

/**
 * Generates the virtual module content with script initialization and helper functions
 */
function generateVirtualModuleContent(
  runtimeImports: string,
  runtimeCode: string,
  scriptsArray: string,
  editorScene: boolean
): string {
  return `
${editorScene ? ASSET_PACKS_BOOT : ASSET_PACKS_NOOP}
${runtimeImports}

${runtimeCode}

export function _initializeScripts(engine) {
  const scriptsArray = ${scriptsArray}
  return runScripts(engine, scriptsArray)
}
`
}

export async function generateInitializeScriptsModule(
  components: BundleComponents,
  workingDirectory: string,
  compositeData: { scripts: Map<string, Script[]>; [key: string]: any } | null,
  opts?: { editorScene?: boolean }
): Promise<{ contents: string; watchFiles: string[] }> {
  const hasScripts = !!compositeData && compositeData.scripts.size > 0

  // scriptless non-editor scenes skip the embedded script runtime entirely
  if (!hasScripts && !opts?.editorScene) {
    return {
      contents: generateScriptStubModuleContent(),
      watchFiles: []
    }
  }

  const runtimeCode = await prepareRuntimeCode(components.fs)

  // default empty implementation if no scripts
  if (!hasScripts) {
    return {
      contents: generateVirtualModuleContent('', runtimeCode, '[]', !!opts?.editorScene),
      watchFiles: []
    }
  }

  // Step 1: Collect all script data
  const scriptData = collectScriptData(compositeData, workingDirectory)

  // Step 2: Update TypeScript declarations
  await updateSdkTypeDeclarations(
    components,
    workingDirectory,
    scriptData.typeImports,
    scriptData.scriptTypes,
    compositeData.scripts.size
  )

  // Step 3: Generate virtual module content
  const contents = generateVirtualModuleContent(
    scriptData.runtimeImports,
    runtimeCode,
    scriptData.scriptsArray,
    !!opts?.editorScene
  )

  return { contents, watchFiles: scriptData.watchFiles }
}

/**
 * Folders that version control, editors and coding agents keep in a scene. The bundle watcher
 * skips them: no scene code lives there, and tools that sync into them, such as the agent skills
 * Creator Hub links into `.claude/skills` and `.agents/skills`, would otherwise rebuild the scene
 * on every sync. Other dot-named folders stay watched, since scene code may import from them.
 */
export const BUNDLE_WATCH_IGNORED_FOLDERS: ReadonlySet<string> = new Set([
  '.git',
  '.claude',
  '.agents',
  '.editor',
  '.dcl-cache'
])

/**
 * The bundle watcher's `ignored` test: dependencies, build output, generated files and the
 * tool folders in `BUNDLE_WATCH_IGNORED_FOLDERS`, judged on the path relative to the scene root.
 */
export function bundleWatchIgnored(root: string, outputFile: string) {
  return (file: string) => {
    const absolute = path.resolve(root, file)
    const relative = path.relative(root, absolute)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return false
    }
    const parts = relative.split(path.sep)
    return (
      parts.includes('node_modules') ||
      parts.includes('dist') ||
      parts.some((part) => BUNDLE_WATCH_IGNORED_FOLDERS.has(part)) ||
      absolute.endsWith('.crdt') ||
      absolute.endsWith('.d.ts') ||
      absolute === outputFile
    )
  }
}
