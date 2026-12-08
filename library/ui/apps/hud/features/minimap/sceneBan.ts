
import type { SceneBanScope } from '@explorer-core/engine/generated'

export const SCENE_BAN_LABEL: Record<SceneBanScope, string> = {
  scene: 'Banned from this scene',
  world: 'Banned from this world'
}

export const SCENE_BAN_NOTICE: Record<SceneBanScope, string> = {
  scene: 'Scene access restricted: you are banned from this scene. It stays unloaded, and players here cannot see you or your Nearby chat.',
  world: 'World access restricted: you are banned from this world. Its scenes stay unloaded, and players here cannot see you or your Nearby chat.'
}

export const SCENE_BAN_NOTICE_MS = 10_000

export const SCENE_BAN_TOAST = 'scene-ban'
