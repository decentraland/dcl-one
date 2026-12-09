import { globSync } from 'fs'
import path from 'path'
import i18next from 'i18next'
import type { Entity, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs/dist-cjs'
import { Composite, Engine, EntityMappingMode } from '@dcl/ecs/dist-cjs'
import type { EditorComponentsTypes } from '@dcl/inspector'
import { EditorComponentNames, dumpEngineToCrdtCommands } from '@dcl/inspector'

import type { CliComponents } from '../components'
import { printError, printWarning } from './beautiful-logs'
import { CliError } from './error'

type CompositeComponents = Pick<CliComponents, 'logger' | 'fs'>
type ScriptComponent = LastWriteWinElementSetComponentDefinition<EditorComponentsTypes['Script']>
type ScriptItem = EditorComponentsTypes['Script']['value'][number]
export type Script = ScriptItem & {
  entity: number
}

const COMPOSITE_FILE_MAX_BYTES = 16 * 1024 * 1024 // 16 MB — sanity cap on hand-authored composites; rejects DoS-shaped inputs without bothering legitimate ones.
/**
 * The watcher rebuilds as soon as a composite changes, and a read can catch the file half-written.
 * The `sdk-commands` data layer (`writeFileAtomically`), which the editor uses under the Bevy
 * preview, replaces the file in one rename. Under the Babylon preview, where every scene on an SDK
 * older than 7.24 opens, Creator Hub saves through its renderer's storage RPC
 * (`renderer/src/modules/rpc/storage.ts`), which writes the file in place with the preload's
 * `fs.writeFile`; any other program can write it in place too. Such a read fails to parse: wait
 * this long and read it once more before reporting the composite as broken.
 */
const PARTIAL_READ_RETRY_MS = 100

async function readComposite(
  components: CompositeComponents,
  filePath: string,
  file: string
): Promise<Composite.Definition> {
  const read = async () => {
    const fileBuffer = await components.fs.readFile(filePath)
    if (fileBuffer.length > COMPOSITE_FILE_MAX_BYTES) {
      throw new Error(
        `Composite file '${file}' is ${fileBuffer.length} bytes (cap ${COMPOSITE_FILE_MAX_BYTES}); refusing to parse.`
      )
    }
    return Composite.fromJson(JSON.parse(new TextDecoder().decode(fileBuffer)))
  }
  try {
    return await read()
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    await new Promise((resolve) => setTimeout(resolve, PARTIAL_READ_RETRY_MS))
    return read()
  }
}

/**
 * Reads every composite of the scene and writes main.crdt from them.
 *
 * When a composite fails to read or instance, `watch` decides what happens. A watching build
 * (`start`, `build --watch`) keeps the last good main.crdt, so an edit caught mid-save does not
 * empty the running scene, and reports `withErrors`. A one-shot build (`build`, `deploy`,
 * `start --no-watch`) fails, so it never ships a main.crdt that misses a composite or predates the
 * latest edits.
 */
export async function getAllComposites(
  components: CompositeComponents,
  workingDirectory: string,
  { watch }: { watch: boolean }
): Promise<{
  watchFiles: string[]
  compositeLines: string[]
  scripts: Map<string, Script[]>
  withErrors: boolean
  maxCompositeEntity: number
}> {
  const failed = new Set<string>()
  const composites: Record<string, Composite.Definition> = {}
  // Discover every composite so build-time recursion (`instanceComposite` →
  // `getCompositeOrNull(childCompositePath)`) can resolve nested references
  // embedded in `main.composite`. Only `main.composite` is later inlined into
  // the JS bundle (`compositeLines` below); secondary composites lazy-load at
  // runtime via `~system/Runtime.readFile`.
  const watchFiles = globSync('**/*.composite', { cwd: workingDirectory })
  if (watchFiles.length > 0) components.logger.debug(`[composite]   .composite: ${watchFiles.join(', ')}`)
  const scripts = new Map<string, Script[]>()

  for (const file of watchFiles) {
    try {
      composites[file] = await readComposite(components, path.join(workingDirectory, file), file)
    } catch (err: any) {
      printError(
        components.logger,
        `Composite '${file}' can't be read. Please check if is a valid JSON and composite formated.`,
        err
      )
      failed.add(file)
    }
  }

  const compositeProvider: Composite.Provider = {
    getCompositeOrNull(src: string): Composite.Resource | null {
      if (src in composites) {
        return { src, composite: composites[src] }
      }
      return null
    }
  }

  const compositeLines: string[] = []

  const engine = Engine()
  for (const compositeSource in composites) {
    try {
      const composite = compositeProvider.getCompositeOrNull(compositeSource)!
      Composite.instance(engine, composite, compositeProvider, {
        entityMapping: {
          type: EntityMappingMode.EMM_DIRECT_MAPPING,
          getCompositeEntity: (compositeEntity: Entity | number) => compositeEntity as Entity
        }
      })

      const ScriptComponent = engine.getComponentOrNull(EditorComponentNames.Script) as ScriptComponent | null
      if (ScriptComponent) {
        for (const [entity, { value }] of engine.getEntitiesWith(ScriptComponent)) {
          for (const script of value) {
            const scriptInstances = scripts.get(script.path) || []
            scriptInstances.push({ ...script, entity })
            scripts.set(script.path, scriptInstances)
          }
        }
      }

      // Only inline `main.composite` into `~sdk/all-composites`. Secondary
      // composites stay on disk and are fetched at runtime via the provider's
      // `loadComposite` (see packages/@dcl/sdk/src/composite-provider.ts).
      if (compositeSource === 'main.composite') {
        compositeLines.push(`'${composite.src}':${JSON.stringify(Composite.toJson(composite.composite))}`)
      }
    } catch (err: any) {
      printError(components.logger, `Composite '${compositeSource}' can't be instanced.`, err)
      failed.add(compositeSource)
    }
  }

  // Compute composite's highest entity number
  let maxCompositeEntity = 0
  for (const composite of Object.values(composites)) {
    for (const component of composite.components) {
      for (const entityId of component.data.keys()) {
        const entityNumber = (entityId & 0xffff) >>> 0
        if (entityNumber > maxCompositeEntity) {
          maxCompositeEntity = entityNumber
        }
      }
    }
  }

  // generate CRDT binary. The scene loads its editor entities from main.crdt, so a dump that is
  // missing a composite would remove them from the scene: never write one.
  const withErrors = failed.size > 0
  if (withErrors && !watch) {
    throw new CliError(
      'BUNDLE_COMPOSITE_FAILED',
      i18next.t('errors.bundle.composite_failed', { composites: [...failed].join(', ') })
    )
  }
  if (withErrors) {
    printWarning(components.logger, 'main.crdt was not updated because a composite failed to build.')
  } else {
    const crdtFilePath = path.join(workingDirectory, 'main.crdt')
    const crdtData = dumpEngineToCrdtCommands(engine as any)
    await components.fs.writeFile(crdtFilePath, crdtData)
  }

  return {
    compositeLines,
    watchFiles,
    scripts,
    withErrors,
    maxCompositeEntity
  }
}
