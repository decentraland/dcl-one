// One progress value for the whole loader. Entering the world waits on several things in turn: the
// realm, the scene's glTF models (the engine reports how many are still pending, and scenes spawn
// them in batches, so the count can jump back up), the player spawn and the render settle. Each
// stage has a floor, and the shown value only ever rises until the loader goes away or a new travel
// starts. Until this loading has seen its scene, the realm connect and the player spawn move the bar
// only a little, below the models: the player is already spawned in the lobby, and a value taken
// before the scene shows would hold the bar above the whole model stage. A loading whose scene
// never shows (it is already loaded) still moves, so its no-progress limit restarts at each step.

import type { SceneLoadingState } from '../../engine/protocol'

export interface LoadingInput {
  scene: SceneLoadingState | null
  playerReady: boolean
  revealing: boolean
  travelling: boolean
}

const CONNECTING = 5
const REALM_CONNECTED = 6
const SPAWNED_BEFORE_SCENE = 8
const MODELS_FROM = 10
const MODELS_TO = 80
const MODELS_SETTLED = 82
const SCENE_SHOWN = 85
const PLAYER_READY = 92
const RENDER_SETTLE = 96

export interface LoadingProgress {
  next: (i: LoadingInput) => number
  reset: () => void
  /** How many times the loading has moved forward: a model loaded, or the next stage began. The
   *  shown value can hold (it never falls, so it can sit above the stage that is still working);
   *  this counts the work itself, for a limit on a loading that stopped moving. */
  advances: () => number
}

export function createLoadingProgress(): LoadingProgress {
  let shown = 0
  let peak = 0
  let counted = false
  let sawScene = false
  let wasTravelling = false
  let last = 0
  let advances = 0

  const reset = (): void => {
    shown = 0
    peak = 0
    counted = false
    sawScene = false
    last = 0
  }

  const stage = ({ scene, playerReady, revealing, travelling }: LoadingInput): number => {
    if (travelling || scene == null || !scene.realmConnected) return CONNECTING
    if (scene.visible) {
      sawScene = true
      const pending = scene.pendingAssets
      // The engine drops the count once the scene's models are settled.
      if (pending == null) return counted ? MODELS_SETTLED : MODELS_FROM
      counted = true
      peak = Math.max(peak, pending)
      return peak === 0 ? MODELS_TO : MODELS_FROM + (MODELS_TO - MODELS_FROM) * (1 - pending / peak)
    }
    if (!sawScene) return playerReady ? SPAWNED_BEFORE_SCENE : REALM_CONNECTED
    if (revealing) return RENDER_SETTLE
    return playerReady ? PLAYER_READY : SCENE_SHOWN
  }

  return {
    next: (i) => {
      // A new travel is a new destination: the bar starts over.
      if (i.travelling && !wasTravelling) reset()
      wasTravelling = i.travelling
      const now = stage(i)
      if (now > last) advances++
      last = now
      shown = Math.max(shown, Math.round(now))
      return shown
    },
    reset,
    advances: () => advances
  }
}
