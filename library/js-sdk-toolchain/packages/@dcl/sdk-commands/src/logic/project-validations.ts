import type { Scene } from '@dcl/schemas'
import path from 'path'
import i18next from 'i18next'

import type { CliComponents } from '../components'
import { colors } from '../components/log'
import { printProgressInfo } from './beautiful-logs'
import { readCompositeJson } from './composite-file'
import { CliError } from './error'
import { getSceneFilePath, getValidSceneJson } from './scene-validations'
import { getInstalledPackageVersion } from './config'
import { getSmartWearableFile, getValidWearableJson } from './portable-experience-sw-validations'
import { getPackageJson } from './project-files'

export type BaseProject = { workingDirectory: string }
export type SceneProject = { kind: 'scene'; scene: Scene } & BaseProject
export type WearableProject = { kind: 'smart-wearable'; scene: Scene } & BaseProject
export type ProjectUnion = SceneProject | WearableProject

/**
 * Asserts that the workingDirectory is a valid project
 */
export async function assertValidProjectFolder(
  components: Pick<CliComponents, 'fs' | 'logger'>,
  workingDirectory: string
): Promise<ProjectUnion> {
  // no validations for now, only check that it exists
  if (!(await components.fs.fileExists(path.resolve(workingDirectory, 'package.json'))))
    throw new CliError(
      'PROJECT_VALIDATIONS_PACKAGE_JSON_REQUIRED',
      i18next.t('errors.project_validations.package_json_required')
    )

  // now we will iterate over different file to evaluate the project kind
  switch (true) {
    case await components.fs.fileExists(getSmartWearableFile(workingDirectory)): {
      await getValidWearableJson(components, workingDirectory)
      return { kind: 'smart-wearable', scene: await getValidSceneJson(components, workingDirectory), workingDirectory }
    }

    case await components.fs.fileExists(getSceneFilePath(workingDirectory)): {
      return { kind: 'scene', scene: await getValidSceneJson(components, workingDirectory), workingDirectory }
    }

    default: {
      throw new CliError(
        'PROJECT_VALIDATIONS_INVALID_PROJECT_KIND',
        i18next.t('errors.project_validations.invalid_project_kind', { workingDirectory })
      )
    }
  }
}

/*
 * Returns true if the project contains an empty node_modules folder
 */
export async function needsDependencies(
  components: Pick<CliComponents, 'fs'>,
  workingDirectory: string
): Promise<boolean> {
  const nodeModulesPath = path.join(workingDirectory, 'node_modules')
  const hasNodeModulesFolder = await components.fs.directoryExists(nodeModulesPath)
  const isNodeModulesEmpty = hasNodeModulesFolder && (await components.fs.readdir(nodeModulesPath)).length === 0

  return !hasNodeModulesFolder || isNodeModulesEmpty
}

/* istanbul ignore next */
const npmBin = /^win/.test(process.platform) ? 'npm.cmd' : 'npm'

/*
 * Runs "npm install" for desired project
 */
export async function installDependencies(
  components: Pick<CliComponents, 'logger' | 'spawner' | 'fs'>,
  workingDirectory: string
): Promise<void> {
  printProgressInfo(components.logger, 'Installing dependencies...')
  // TODO: test in windows
  await components.spawner.exec(workingDirectory, npmBin, ['install'])
  printProgressInfo(components.logger, colors.white('✅ Installing dependencies...'))
}

/**
 * Run NPM commands
 */
export async function npmRun(
  components: Pick<CliComponents, 'spawner'>,
  cwd: string,
  command: string,
  ...args: string[]
): Promise<void> {
  // TODO: test in windows
  await components.spawner.exec(cwd, npmBin, ['run', command, '--silent', '--', ...args], { env: process.env as any })
}

/**
 * NPM commands
 */
export async function npmCommand(
  components: Pick<CliComponents, 'spawner'>,
  cwd: string,
  command: string,
  ...args: string[]
): Promise<void> {
  await components.spawner.exec(cwd, npmBin, [command, ...args, '--silent'], { env: process.env as any })
}

/**
 * Start validations to make the scene work.
 * Addd js-runtime package, so you can auto-import all the ~system modules.
 */
export async function startValidations(components: Pick<CliComponents, 'spawner' | 'fs' | 'logger'>, cwd: string) {
  try {
    const sdkVersion = await getInstalledPackageVersion(components, '@dcl/sdk', cwd)
    const packageJsonPath = path.resolve(cwd, 'package.json')

    if (!(await components.fs.fileExists(packageJsonPath))) {
      return
    }
    const packageJson = await getPackageJson(components, cwd)

    // Ignore relative or s3 versions
    const sdkPackageVersion =
      (packageJson.dependencies && packageJson.dependencies['@dcl/sdk']) ||
      (packageJson.devDependencies && packageJson.devDependencies['@dcl/sdk'])
    if (
      sdkPackageVersion?.startsWith('https://') ||
      sdkPackageVersion?.startsWith('file://') ||
      sdkPackageVersion === '7.0.0'
    ) {
      return
    }

    // an aliased sdk (npm:@scope/sdk@x) takes its js-runtime from the same scope
    const aliasScope = sdkPackageVersion?.match(/^npm:(@[^/]+)\/sdk@/)?.[1]
    const jsRuntimeVersion = aliasScope ? `npm:${aliasScope}/js-runtime@${sdkVersion}` : sdkVersion

    if (
      packageJson.dependencies &&
      (packageJson.dependencies['@dcl/js-runtime'] || packageJson.dependencies['@dcl/sdk'])
    ) {
      packageJson.dependencies['@dcl/js-runtime'] = jsRuntimeVersion
      if (packageJson.devDependencies && packageJson.devDependencies['@dcl/js-runtime']) {
        delete packageJson.devDependencies['@dcl/js-runtime']
      }
    } else {
      packageJson.devDependencies = packageJson.devDependencies || {}
      packageJson.devDependencies['@dcl/js-runtime'] = jsRuntimeVersion
    }
    await components.fs.writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2), 'utf-8')
  } catch (e: any) {
    components.logger.error('Failed to run scene validations', e.message)
  }
}

/**
 * Returns true if the scene is an "editor scene" that requires the asset-packs runtime.
 *
 * A scene is an editor scene when its main.composite file contains at least one
 * asset-packs component other than `asset-packs::Script`. The Script component is
 * a build-time-only construct (it defines JavaScript scripts bundled separately via
 * `generateInitializeScriptsModule`) and does not require the `initAssetPacks` runtime.
 * Only Action/Trigger/State and similar runtime components need `initAssetPacks`.
 *
 * Evaluated on every (re)build when `~sdk/script-utils` is generated.
 */
export async function isEditorScene(components: Pick<CliComponents, 'fs'>, workingDirectory: string): Promise<boolean> {
  const mainComposite = await mainCompositeComponents(components, workingDirectory)
  // asset-packs::Script is a build-time component — it doesn't require the initAssetPacks runtime entrypoint.
  return mainComposite.some(({ name }) => name.startsWith('asset-packs::') && name !== 'asset-packs::Script')
}

const MAIN_COMPOSITE = 'assets/scene/main.composite'
const ASSET_PATH_TOKEN = '{assetPath}'

type CompositeComponent = { name: string; data?: unknown }

/**
 * Says whether the composites of an editor scene need asset-packs to have `@dcl/sdk/network`: only
 * for synced entities and the Admin Toolkit, in one of `composites`, the `.composite` files that the
 * build puts in `main.crdt`, or in a composite that an action spawns. Undefined when nothing needs
 * it and one of those `.composite` files cannot be read.
 */
export async function editorSceneNeedsNetwork(
  components: Pick<CliComponents, 'fs'>,
  workingDirectory: string,
  composites: string[]
): Promise<boolean | undefined> {
  const files = new Set([MAIN_COMPOSITE, ...composites.map((file) => file.split(path.sep).join('/'))])
  const pending = [...files]
  const read = new Set<string>()
  let unreadable = false
  // `main.composite` first: without it there is no telling whether this is an editor scene
  while (pending.length) {
    const src = pending.shift()!
    if (read.has(src)) continue
    read.add(src)
    const composite = await compositeComponents(components, workingDirectory, src)
    if (!composite) {
      if (src === MAIN_COMPOSITE) {
        return (await components.fs.fileExists(path.resolve(workingDirectory, src))) ? undefined : false
      }
      // a spawned composite that the build cannot read may hold synced entities
      if (!files.has(src)) return true
      unreadable = true
      continue
    }
    for (const { name, data } of composite) {
      // the editor leaves a component in the composite after its last entity is removed
      if (!Object.keys(Object(data)).length) continue
      // asset-packs names the later versions of a component with a suffix
      if (name === 'core-schema::Sync-Components' || name.startsWith('asset-packs::AdminTools')) return true
      if (name.startsWith('asset-packs::Actions')) {
        const spawned = spawnedComposites(data, src)
        if (!spawned) return true
        pending.push(...spawned)
      }
    }
  }
  return unreadable ? undefined : false
}

/** The composites that the actions of a component spawn; undefined when one of them cannot be told. */
function spawnedComposites(data: unknown, src: string): string[] | undefined {
  const spawned: string[] = []
  for (const entity of Object.values(Object(data))) {
    const actions = Object(Object(entity).json).value
    if (!Array.isArray(actions)) {
      if (JSON.stringify(entity).includes('spawn_entity')) return undefined
      continue
    }
    for (const action of actions) {
      if (Object(action).type !== 'spawn_entity') continue
      try {
        const payload = JSON.parse(action.jsonPayload)
        if (typeof payload.src !== 'string') return undefined
        // asset-packs replaces the token with the folder of the composite that holds the action
        const file = path.posix.normalize(payload.src.split(ASSET_PATH_TOKEN).join(path.posix.dirname(src)))
        // the build reads only the scene's own files; on Windows a drive or a backslash leaves the scene too
        if (file.startsWith('..') || file.includes('\\') || path.win32.parse(file).root) return undefined
        spawned.push(file)
      } catch {
        return undefined
      }
    }
  }
  return spawned
}

async function mainCompositeComponents(
  components: Pick<CliComponents, 'fs'>,
  workingDirectory: string
): Promise<CompositeComponent[]> {
  // Malformed composite — treat as non-editor scene to avoid bundling unnecessary code
  return (await compositeComponents(components, workingDirectory, MAIN_COMPOSITE)) ?? []
}

async function compositeComponents(
  components: Pick<CliComponents, 'fs'>,
  workingDirectory: string,
  src: string
): Promise<CompositeComponent[] | undefined> {
  const file = path.resolve(workingDirectory, src)
  if (!(await components.fs.fileExists(file))) return undefined

  try {
    const json = await readCompositeJson(components, file, src)
    return (json.components as { name?: unknown }[]).filter(
      (component): component is CompositeComponent => typeof component.name === 'string'
    )
  } catch {
    return undefined
  }
}
