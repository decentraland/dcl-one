// One progress value for the whole loader. Entering a world waits on the realm, the scene's glTF models (their pending count can jump back up as batches spawn), the player spawn and the render settle.
// Each stage has a floor; the value only rises until the loader goes or a new travel starts. Before the scene shows, the realm connect and spawn move the bar only a little, so they don't hold it above the model stage.
// A loading whose scene is already loaded still moves, so its no-progress limit restarts at each step.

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
  /** Count of forward moves (a model loaded, or a stage begun); the shown value can hold, so this counts the work for the no-progress limit. */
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
