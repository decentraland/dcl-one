import type { IEngine } from '@dcl/ecs'
import {
  assetLoadLoadingStateSystem,
  audioEventsSystem,
  Composite,
  engine,
  pointerEventsSystem,
  raycastSystem,
  timers,
  triggerAreaEventsSystem,
  tweenSystem,
  videoEventsSystem
} from '@dcl/ecs'
import { ReactEcsRenderer } from '@dcl/react-ecs'
import { readFile } from '~system/Runtime'
import { decodeUtf8 } from '../internal/utf8'
import { isStateSyncronized } from '../network'
import { setLoader } from './current'
import type { LevelEntry, Loader, LoaderHost } from './loader'
import { createLoader } from './loader'
import { createScopes } from './scope'

/** What the build knows of the scene's levels. */
export type LevelIndex = {
  levels: LevelEntry[]
  /** The components that levels use. */
  components: { name: string; jsonSchema?: unknown }[]
  /** The highest number of an entity that the scene has from the start. */
  maxSceneEntity: number
}

function defineComponents(engine: IEngine, components: LevelIndex['components']) {
  for (const { name, jsonSchema } of components) {
    try {
      const composite = { version: 1, components: [{ name, jsonSchema, data: new Map() }] }
      Composite.instance(engine, { src: '', composite }, { getCompositeOrNull: () => null }, { rootEntity: engine.RootEntity })
    } catch (error) {
      console.error(`Levels can't use the component ${name}`, error)
    }
  }
}

/** Called by the code that the build adds to a scene with levels, before the scene's own. */
export function startLevels(
  { levels, components, maxSceneEntity }: LevelIndex,
  parts: Pick<LoaderHost, 'scripts' | 'runScripts' | 'parts'>
): Loader {
  defineComponents(engine, components)
  const scopes = createScopes({
    engine,
    timers: [timers, globalThis],
    listeners: [
      pointerEventsSystem,
      raycastSystem,
      videoEventsSystem,
      audioEventsSystem,
      assetLoadLoadingStateSystem,
      tweenSystem,
      triggerAreaEventsSystem,
      ReactEcsRenderer
    ]
  })
  const loader = createLoader(engine, {
    ...parts,
    levels,
    maxSceneEntity,
    scopes,
    isSynced: isStateSyncronized,
    readFile: async (fileName) => decodeUtf8((await readFile({ fileName })).content)
  })
  setLoader(loader)
  return loader
}
