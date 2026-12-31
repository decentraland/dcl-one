// Places on dcl.dev that scenarios share.
import { ConsoleError } from './console.ts'
import type { Explorer } from './explorer.ts'
import { closeToRest } from './rest.ts'
import { isWorld } from './run-scenario.ts'
import type { Place } from './scenario.ts'
import { sleep, until } from './wait.ts'

/** How long the Plaza's guide is given to start; it took 3 to 4 s once the scene had settled. */
const GUIDE_START_MS = 10_000

export const PLAZA: Place = { name: 'genesis plaza', position: [0, -1], title: /genesis.*plaza/i, prepare: endGuide }

/** `genesis`, a world (`x.dcl.eth`), a parcel (`-71,-18`) or a realm's address, such as the preview
 *  of a scene on this computer. */
export function place(name: string): Place {
  if (name === 'genesis') return PLAZA
  if (isWorld(name)) return { name, realm: name }
  if (/^https?:\/\/[^\s/]/.test(name)) return { name, realm: name }
  const parcel = /^(-?\d+),(-?\d+)$/.exec(name)
  if (!parcel) throw new Error(`"${name}" is no place: use genesis, a world such as x.dcl.eth, a parcel such as -71,-18, or a realm's address`)
  return { name, position: [Number(parcel[1]), Number(parcel[2])] }
}

/** The places a parameter lists, with spaces between. */
export function parsePlaces(list: string): Place[] {
  return list.trim().split(/\s+/).filter(Boolean).map(place)
}

/** The clients whose guide has ended or never came: a guest who ended it is not shown it again. */
const guided = new WeakSet<Explorer>()

/** Close what opened with the world and end the Plaza's guide, which takes the player's camera and
 *  movement a few seconds after the first arrival. A Plaza without a guide only costs the wait. */
export async function endGuide(explorer: Explorer, { startMs = GUIDE_START_MS, pollMs = 250 } = {}): Promise<void> {
  await closeToRest(explorer)
  if (guided.has(explorer)) return
  const deadline = performance.now() + startMs
  let holds = await guideHoldsCamera(explorer)
  while (!holds && performance.now() < deadline) {
    await sleep(pollMs)
    holds = await guideHoldsCamera(explorer)
  }
  if (holds) {
    await explorer.key('KeyF')
    await until(() => guideHoldsCamera(explorer), (held) => !held, { timeoutMs: 15_000, what: "the Plaza's guide to end" })
    await explorer.keyboardReleased()
  }
  guided.add(explorer)
}

/** Whether a scene's cinematic camera refuses the player's own. */
async function guideHoldsCamera(explorer: Explorer): Promise<boolean> {
  try {
    await explorer.setCameraMode('third_person')
    return false
  } catch (error) {
    if (error instanceof ConsoleError && /"mode":\s*"cinematic"/.test(error.output)) return true
    throw error
  }
}
