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
import players from '../players'
import { setLoader } from './current'
import type { LevelEntry, Loader, LoaderHost } from './loader'
import { createLoader } from './loader'
import { createScopes } from './scope'

/** The highest number of an entity in the scene's composites, which the build sets. */
declare const DCL_MAX_COMPOSITE_ENTITY: number | undefined

/** What the build knows of the scene's levels. */
export type LevelIndex = {
  levels: LevelEntry[]
  /** The components that levels use. */
  components: { name: string; jsonSchema?: unknown }[]
}

function defineComponents(engine: IEngine, components: LevelIndex['components']) {
  for (const { name, jsonSchema } of components) {
    try {
      const composite = { version: 1, components: [{ name, jsonSchema, data: new Map() }] }
      Composite.instance(
        engine,
        { src: '', composite },
        { getCompositeOrNull: () => null },
        { rootEntity: engine.RootEntity }
      )
    } catch (error) {
      console.error(`Levels can't use the component ${name}`, error)
    }
  }
}

/** Called by the code that the build adds to a scene with levels, before the scene's own. */
export function startLevels(
  { levels, components }: LevelIndex,
  host: Pick<LoaderHost, 'scripts' | 'runScripts' | 'parts'>,
  startSmartItems: (loader: Loader) => void
) {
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
      ReactEcsRenderer,
      players
    ]
  })
  const loader = createLoader(engine, {
    ...host,
    levels,
    maxSceneEntity: typeof DCL_MAX_COMPOSITE_ENTITY === 'undefined' ? 0 : DCL_MAX_COMPOSITE_ENTITY,
    scopes,
    isSynced: isStateSyncronized,
    readFile: async (fileName) => decodeUtf8((await readFile({ fileName })).content)
  })
  setLoader(loader)
  // Smart items define their own components, and the levels those that are left
  startSmartItems(loader)
  defineComponents(engine, components)
}
