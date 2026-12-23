// Places on dcl.dev that scenarios share.
import { ConsoleError } from './console.ts'
import type { Explorer } from './explorer.ts'
import { closeToRest } from './rest.ts'
import type { Place } from './scenario.ts'
import { sleep, until } from './wait.ts'

/** How long the Plaza's guide is given to start; it took 3 to 4 s once the scene had settled. */
const GUIDE_START_MS = 10_000

export const PLAZA: Place = { name: 'genesis plaza', position: [0, -1], title: /genesis.*plaza/i, prepare: endGuide }

/** The clients whose guide has ended or never came: a guest who ended it is not shown it again. */
const guided = new WeakSet<Explorer>()

/** Close what opened with the world and end the Plaza's guide, which takes the player's camera and
 *  movement a few seconds after the first arrival. A Plaza without a guide only costs the wait. */
export async function endGuide(explorer: Explorer, { startMs = GUIDE_START_MS, pollMs = 250 } = {}): Promise<void> {
  await closeToRest(explorer)
  if (guided.has(explorer)) return
  guided.add(explorer)
  const deadline = performance.now() + startMs
  while (!(await guideHoldsCamera(explorer))) {
    if (performance.now() >= deadline) return
    await sleep(pollMs)
  }
  await explorer.key('KeyF')
  await until(() => guideHoldsCamera(explorer), (held) => !held, { timeoutMs: 15_000, what: "the Plaza's guide to end" })
  await explorer.keyboardReleased()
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
