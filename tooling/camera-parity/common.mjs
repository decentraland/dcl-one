// What both drivers share: the suites, the camera levels and their names in each client, the
// measurement spot, and a small option parser. Node built-ins only.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const HERE = import.meta.dirname

/** The levels a run directory is split by, and the name each client's camera switch takes. */
export const LEVELS = {
  first: { bevy: 'first_person', unity: 'first_person' },
  third: { bevy: 'third_person', unity: 'third_person' },
  drone: { bevy: 'drone', unity: 'drone_view' },
}

/** The Locomotion Track scene (base parcel 20,40) of the sdk7testscenes.dcl.eth world on zone:
 *  76 m of flat ground north of the spawn, 52 m south and 64 m to either side. */
export const TRACK = { realm: 'sdk7testscenes.dcl.eth', parcel: '20,40', base: [20, 40], spawn: '64,0,52,0' }

export const log = (o) => console.log(JSON.stringify(o))
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitFor(fn, { timeout = 120_000, every = 500, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch {}
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

/** `look` and `fov` name the suites in `scenarios/`; anything else is a directory or a file. */
export function suitePath(name) {
  return ['look', 'fov'].includes(name) ? path.join(HERE, 'scenarios', name) : path.resolve(name)
}

/** The scenarios of a suite (a directory of JSON files, or one file with one or an array). */
export function loadSuite(name, only) {
  const p = suitePath(name)
  const files = statSync(p).isDirectory()
    ? readdirSync(p).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(p, f))
    : [p]
  const all = files.flatMap((f) => [JSON.parse(readFileSync(f, 'utf8'))].flat())
  const wanted = only ? String(only).split(',') : null
  return all.filter((s) => !wanted || wanted.some((w) => s.id.includes(w)))
}

/** The suite with every scenario's `fps` set, written as one file per scenario under `dir`, for a
 *  recorder that takes the frame rate from the scenario. Returns the directory. */
export function writeSuiteAt(scenarios, fps, dir) {
  mkdirSync(dir, { recursive: true })
  for (const s of scenarios) writeFileSync(path.join(dir, `${s.id}.json`), JSON.stringify({ ...s, fps }, null, 1) + '\n')
  return dir
}

export function levelsOf(list) {
  const levels = String(list).split(',').map((l) => l.trim()).filter(Boolean)
  for (const l of levels) if (!LEVELS[l]) throw new Error(`unknown level ${l}: first, third or drone`)
  return levels
}

/** `--name value` options and `--flag` switches; `spec` maps each option to its default
 *  (a boolean default makes it a switch). Unknown options throw. */
export function parseArgs(argv, spec) {
  const out = { ...spec }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`)
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (!(key in spec)) throw new Error(`unknown option ${a}`)
    if (typeof spec[key] === 'boolean') out[key] = true
    else {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      out[key] = argv[++i]
    }
  }
  return out
}

export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
