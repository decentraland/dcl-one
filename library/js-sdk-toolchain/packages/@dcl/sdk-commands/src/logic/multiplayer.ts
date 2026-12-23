import type { Metafile } from 'esbuild'
import fs from 'fs'
import path from 'path'

import type { CliComponents } from '../components'
import { colors } from '../components/log'
import { printProgressInfo, printWarning } from './beautiful-logs'

const SCRIPT_UTILS_MODULE = 'sdk-scripts:script-utils'
const ENGINE_API_MODULE = '~system/EngineApi'

export type MultiplayerUsage = {
  /** The bundle holds code that talks to the scene's server: sync, its messages or storage. */
  server: boolean
  /** Who pulled that code in, for the build log. */
  reasons: string[]
  /** The scene's own code uses the deprecated `MessageBus`; what its dependencies use does not count. */
  messageBus: boolean
}

export type BundleFolders = {
  workingDirectory: string
  sdk: string
}

function realPath(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch {
    return file
  }
}

function readSource(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file)
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * Says whether a bundle needs the scene's multiplayer server, from the modules esbuild kept in it.
 *
 * `@dcl/sdk/network` and `@dcl/sdk/server` sync, send and store through the server and nothing
 * else. Scene code that takes `isServer` from `~system/EngineApi` has a part for the server too.
 * `MessageBus` does not count: its messages go from player to player.
 */
export function detectMultiplayerUsage(metafile: Metafile, folders: BundleFolders): MultiplayerUsage {
  const sdk = realPath(folders.sdk)
  const files = new Map<string, string>()
  const fileOf = (input: string): string => {
    let file = files.get(input)
    if (file === undefined) {
      file = realPath(path.resolve(folders.workingDirectory, input))
      files.set(input, file)
    }
    return file
  }
  const serverModule = (input: string): string | undefined => {
    const [folder] = path.relative(sdk, fileOf(input)).split(path.sep)
    return folder === 'network' || folder === 'server' ? `@dcl/sdk/${folder}` : undefined
  }
  const nameOf = (input: string): string => {
    if (input === SCRIPT_UTILS_MODULE) return 'synced entities or Admin Toolkit in the composites of the scene'
    const resolved = fileOf(input)
    const file = isInside(sdk, resolved) ? path.join('node_modules/@dcl/sdk', path.relative(sdk, resolved)) : input
    const normalized = file.replace(/\\/g, '/')
    const nodeModules = normalized.lastIndexOf('node_modules/')
    return nodeModules >= 0 ? normalized.slice(nodeModules + 'node_modules/'.length) : normalized
  }

  const kept = new Set<string>()
  for (const output of Object.values(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput > 0) kept.add(input)
    }
  }
  const workingDirectory = realPath(folders.workingDirectory)
  const isMessageBus = (input: string) => path.relative(sdk, fileOf(input)) === 'message-bus.js'
  const isSceneCode = (input: string) =>
    isInside(workingDirectory, fileOf(input)) && !input.split(/[\\/]/).includes('node_modules')
  const messageBus =
    [...kept].some(isMessageBus) &&
    [...kept].some(
      (input) =>
        isSceneCode(input) &&
        metafile.inputs[input]?.imports.some((imported) => !imported.external && isMessageBus(imported.path))
    )
  // The runtime gives the scene `~system/EngineApi`, so the build report holds no more of it than the import.
  const checksIsServer = (input: string) =>
    isSceneCode(input) &&
    metafile.inputs[input]?.imports.some((imported) => imported.external && imported.path === ENGINE_API_MODULE) &&
    /\bisServer\b/.test(readSource(fileOf(input)))
  const serverChecks = [...kept].filter(checksIsServer).map((input) => `${nameOf(input)} → isServer`)
  if (![...kept].some(serverModule)) return { server: serverChecks.length > 0, reasons: serverChecks, messageBus }

  const importers = (inputs: Iterable<string>): string[] => {
    const reasons = new Set<string>()
    for (const input of inputs) {
      if (serverModule(input)) continue
      for (const imported of metafile.inputs[input].imports) {
        const module = imported.external ? undefined : serverModule(imported.path)
        if (module) reasons.add(`${nameOf(input)} → ${module}`)
      }
    }
    return [...reasons]
  }
  // esbuild keeps what a file imports for its side effects, even when it drops the file's own code
  const reasons = importers(kept)
  if (!reasons.length) reasons.push(...importers(Object.keys(metafile.inputs)))
  return { server: true, reasons: [...reasons, ...serverChecks], messageBus }
}

/**
 * Makes scene.json's `authoritativeMultiplayer` follow what the build found. Preview and our infra
 * start a server for a scene only when it is on.
 */
export async function updateMultiplayerFlag(
  components: Pick<CliComponents, 'fs' | 'logger'>,
  workingDirectory: string,
  usage: MultiplayerUsage
): Promise<void> {
  const file = path.join(workingDirectory, 'scene.json')
  try {
    const raw = await components.fs.readFile(file, 'utf-8')
    const scene = JSON.parse(raw)
    if ((scene.authoritativeMultiplayer === true) !== usage.server) {
      if (usage.server) scene.authoritativeMultiplayer = true
      else delete scene.authoritativeMultiplayer
      await components.fs.writeFile(file, JSON.stringify(scene, null, 2) + (raw.endsWith('\n') ? '\n' : ''))
    }
  } catch (error) {
    printWarning(components.logger, `Could not update authoritativeMultiplayer in scene.json: ${error}`)
    return
  }

  const outcome = usage.server ? `${colors.bold('needed')} (${usage.reasons.join(', ')})` : colors.bold('not needed')
  printProgressInfo(components.logger, `Multiplayer server: ${outcome}`)
}
