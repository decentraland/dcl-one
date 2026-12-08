// Marker on events the HUD re-dispatches onto the engine canvas, since winit listens there and a HUD overlay swallows input.
// The clone takes the same capture path as real input, so without the marker the forwarder would re-enter itself. Global-input handlers skip marked clones via isForwarded(); the engine still receives them.

const MARK = '__hudForwardedToCanvas'

export function markForwarded<T extends Event>(e: T): T {
  ;(e as unknown as Record<string, boolean>)[MARK] = true
  return e
}

export function isForwarded(e: Event): boolean {
  return (e as unknown as Record<string, unknown>)[MARK] === true
}
