// The names of an optimized engine's functions, which it doesn't carry itself: its build writes them
// to a file of their own (`keep_names` in build-web.py), by the number Chrome knows each one by.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import { plainName } from './function-name.ts'

export interface EngineNames {
  /** The revision of the engine they belong to. */
  revision: string
  /** By function number. */
  names: string[]
}

/** Read the names, or with `only: 'revision'` just whose they are. */
export async function readEngineNames(file: string, { only }: { only?: 'revision' } = {}): Promise<EngineNames> {
  const source = createReadStream(file)
  const lines = createInterface({ input: source.pipe(createGunzip()), crlfDelay: Infinity })
  let revision: string | undefined
  const names: string[] = []
  try {
    for await (const line of lines) {
      if (revision === undefined) {
        revision = /^engine (\S+)$/.exec(line)?.[1]
        if (revision === undefined) break
        if (only) break
        continue
      }
      const at = line.indexOf(':')
      names[Number(line.slice(0, at))] = line.slice(at + 1).replace(/\\([0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    }
  } catch (error) {
    throw new Error(`${file} can't be read as the names of an engine's functions`, { cause: error })
  } finally {
    source.destroy()
  }
  if (revision === undefined) throw new Error(`${file} doesn't say which engine's functions it names`)
  return { revision, names }
}

/** Refuse the names of another engine: they would be wrong without looking so. */
export function checkNames({ revision }: Pick<EngineNames, 'revision'>, version: string): void {
  if (!version.includes(revision)) throw new Error(`the names are those of the engine ${revision}, and this is ${version}`)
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

/** How to get the names of the engine that says it is `version`. */
export function namesCommand(version: string): string | undefined {
  const [revision] = /[0-9a-f]{40}/.exec(version) ?? []
  return revision && `gh run download --repo decentraland/dcl-one --name bevy-explorer-names-${revision}`
}
