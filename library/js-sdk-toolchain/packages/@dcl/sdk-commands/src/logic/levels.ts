import { existsSync, globSync } from 'fs'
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
  /** The paths of the scripts that the levels use and the project has. */
  scripts: string[]
  watchFiles: string[]
}

type Level = {
  entry: Levels['index']['levels'][number]
  components: Levels['index']['components']
  scripts: string[]
}

type Json = { [key: string]: any } | undefined

function getText(value: Json, key: string): string {
  const text = value?.[key]
  if (typeof text !== 'string') throw new Error(`it has no ${key}`)
  return text
}

/** All that the build needs of a level, or an error if any of it is missing. */
function readLevel(text: string, levelPath: string): Level {
  const file: Json = JSON.parse(text)
  const entry = { id: getText(file, 'id'), name: getText(file, 'name'), path: levelPath }
  const list = file?.composite?.components
  if (!Array.isArray(list)) throw new Error('it has no components')

  const components: Level['components'] = []
  const scripts: string[] = []
  for (const component of list as Json[]) {
    const name = getText(component, 'name')
    if (EDITOR_COMPONENT.test(name)) continue
    // The SDK has the schemas of its own components
    components.push(name.startsWith('core::') ? { name } : { name, jsonSchema: component?.jsonSchema })
    if (!SCRIPT_COMPONENT.test(name)) continue
    for (const part of Object.values<Json>(component?.data ?? {})) {
      const items = part?.json?.value
      if (!Array.isArray(items)) continue
      for (const item of items as Json[]) if (typeof item?.path === 'string') scripts.push(item.path)
    }
  }
  return { entry, components, scripts }
}

/** Reads what a build needs of the levels that the scene can load while it plays. */
export async function readLevels(
  components: Pick<CliComponents, 'logger' | 'fs'>,
  workingDirectory: string
): Promise<Levels> {
  const watchFiles = globSync(LEVEL_FILES, { cwd: workingDirectory }).sort()
  const levels: Levels['index']['levels'] = []
  const byName = new Map<string, Levels['index']['components'][number]>()
  const scripts = new Set<string>()
  const missing = new Set<string>()

  for (const file of watchFiles) {
    const levelPath = file.split(path.sep).join('/')
    try {
      const text = new TextDecoder().decode(await components.fs.readFile(path.join(workingDirectory, file)))
      const level = readLevel(text, levelPath)
      levels.push(level.entry)
      for (const component of level.components) {
        if (!byName.has(component.name)) byName.set(component.name, component)
      }
      for (const script of level.scripts) {
        if (scripts.has(script) || missing.has(script)) continue
        if (existsSync(path.join(workingDirectory, script))) {
          scripts.add(script)
          continue
        }
        missing.add(script)
        printWarning(components.logger, i18next.t('warnings.bundle.level_script_missing', { level: levelPath, script }))
      }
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
