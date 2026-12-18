import type { IEngine } from '@dcl/ecs'

// Keep initialization scoped to the transport's engine. Failure leaves the
// server unavailable so a partial restore cannot replace the last good save.
const starting = new WeakSet<IEngine>()

export function beginStartup(engine: IEngine) {
  if (starting.has(engine)) throw new Error('Server recovery already started')
  starting.add(engine)
  return () => starting.delete(engine)
}

export function isStarting(engine: IEngine) {
  return starting.has(engine)
}
