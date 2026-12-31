// The names of an optimized engine's functions, which it doesn't carry itself: its build writes them
// to a file of their own (`keep_names` in build-web.py), by the number Chrome knows each one by.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import { ENGINE_WASM } from '../driver/dcl-dev.ts'
import { plainName } from './function-name.ts'

export interface EngineNames {
  /** The commit of the engine they belong to. */
  revision: string
  /** The digest of its file: two engines of one commit can differ. */
  digest: string
  /** By function number. */
  names: string[]
}

/** Read the names, or with `only: 'owner'` just whose they are. */
export async function readEngineNames(file: string, { only }: { only?: 'owner' } = {}): Promise<EngineNames> {
  const unpacked = createGunzip()
  const packed = createReadStream(file).on('error', (error) => unpacked.destroy(error))
  const lines = createInterface({ input: packed.pipe(unpacked), crlfDelay: Infinity })
  let owner: Pick<EngineNames, 'revision' | 'digest'> | undefined
  const names: string[] = []
  try {
    for await (const line of lines) {
      if (!owner) {
        const [, revision, digest] = /^engine ([0-9a-f]{40}) ([0-9a-f]{64})$/.exec(line) ?? []
        if (!revision || !digest) break
        owner = { revision, digest }
        if (only) break
        continue
      }
      const at = line.indexOf(':')
      names[Number(line.slice(0, at))] = line.slice(at + 1).replace(/\\([0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    }
  } catch (error) {
    throw new Error(`${file} can't be read as the names of an engine's functions: ${(error as Error).message}`, { cause: error })
  } finally {
    packed.destroy()
    unpacked.destroy()
  }
  if (!owner) throw new Error(`${file} doesn't say which engine's functions it names`)
  return { ...owner, names }
}

/** Refuse the names of another engine than the one in a build's folder: they would be wrong without
 *  looking so. */
export async function checkNamesOfBuild({ revision, digest }: Pick<EngineNames, 'revision' | 'digest'>, folder: string): Promise<void> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path.join(folder, ENGINE_WASM))) hash.update(chunk as Buffer)
  if (hash.digest('hex') !== digest) throw new Error(`the names are those of another engine, compiled from ${revision}, not of the one in ${folder}`)
}

/** The same for the live page, whose engine is known by its commit alone: CI compiles one of it. */
export function checkNamesOfVersion({ revision }: Pick<EngineNames, 'revision'>, version: string): void {
  if (version !== `bevy-web-${revision}`) throw new Error(`the names are those of the engine ${revision}, and this is ${version}`)
}

/** The engine's own file: a scene's runtime has functions of the same numbers. */
export const ENGINE = /\/engine\/pkg\/webgpu_build_bg\.wasm/

/** A stack that the page printed, with the engine's functions by their names. */
export function nameStack(text: string, names: readonly string[]): string {
  return text.replace(/\S+:wasm-function\[(\d+)\]:0x[0-9a-f]+/g, (place, index: string) => {
    const name = ENGINE.test(place) ? names[Number(index)] : undefined
    return name === undefined ? place : plainName(name)
  })
}

/** How to get the names of the engine that says it is `version`, from the run that compiled it. */
export function namesCommand(version: string): string | undefined {
  const [, revision] = /^bevy-web-([0-9a-f]{40})$/.exec(version) ?? []
  const name = `bevy-explorer-names-${revision}`
  const ours = '[.artifacts[] | select(.workflow_run.head_repository_id == .workflow_run.repository_id)][0].workflow_run.id'
  return revision && `gh run download --repo decentraland/dcl-one --name ${name} $(gh api "repos/decentraland/dcl-one/actions/artifacts?name=${name}" --jq "${ours}")`
}
