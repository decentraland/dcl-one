import { globSync } from 'fs'
import path from 'path'
import i18next from 'i18next'

import type { CliComponents } from '../components'
import { printWarning } from './beautiful-logs'

const LEVEL_FILES = 'assets/levels/*/level.json'
const SCRIPT_COMPONENT = /^asset-packs::Script(-v\d+)?$/
/** What the editor keeps for itself in a level, which no scene has. */
const EDITOR_COMPONENT = /^(inspector::|composite::root$)/

export type Levels = {
  /** What `startLevels` of `@dcl/sdk/levels/start` takes. The contents are read when a level loads. */
  index: {
    levels: { id: string; name: string; path: string }[]
    components: { name: string; jsonSchema?: unknown }[]
  }
  /** The paths of the scripts that the levels use. */
  scripts: string[]
  watchFiles: string[]
}

type LevelFile = {
  id: string
  name: string
  composite: {
    components: {
      name: string
      jsonSchema?: unknown
      data: Record<string, { json?: { value?: { path: string }[] } }>
    }[]
  }
}

/** Reads what a build needs of the levels that the scene can load while it plays. */
export async function readLevels(
  components: Pick<CliComponents, 'logger' | 'fs'>,
  workingDirectory: string
): Promise<Levels> {
  const watchFiles = globSync(LEVEL_FILES, { cwd: workingDirectory }).sort()
  const levels: Levels['index']['levels'] = []
  const byName = new Map<string, { name: string; jsonSchema?: unknown }>()
  const scripts = new Set<string>()

  for (const file of watchFiles) {
    const levelPath = file.split(path.sep).join('/')
    try {
      const text = new TextDecoder().decode(await components.fs.readFile(path.join(workingDirectory, file)))
      const { id, name, composite }: LevelFile = JSON.parse(text)
      for (const component of composite.components) {
        if (EDITOR_COMPONENT.test(component.name)) continue
        if (!byName.has(component.name)) {
          const { name, jsonSchema } = component
          // The SDK has the schemas of its own components
          byName.set(name, name.startsWith('core::') ? { name } : { name, jsonSchema })
        }
        if (!SCRIPT_COMPONENT.test(component.name)) continue
        for (const { json } of Object.values(component.data)) {
          for (const script of json?.value ?? []) scripts.add(script.path)
        }
      }
      levels.push({ id, name, path: levelPath })
    } catch (error: any) {
      printWarning(
        components.logger,
        i18next.t('warnings.bundle.level_failed', { level: levelPath, error: error.message })
      )
    }
  }
  return {
    index: { levels, components: [...byName.values()] },
    scripts: [...scripts],
    watchFiles: watchFiles.map((file) => path.join(workingDirectory, file))
  }
}
