// Loads the SDK components of library/protocol (linked as @dcl/protocol) with protobufjs: the
// generator writes the encoders from them, and test/encoders.test.ts makes values from them.

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const protobuf = require('protobufjs')

const PROTO = path.join(path.dirname(require.resolve('@dcl/protocol/package.json')), 'proto')
const COMPONENTS = 'decentraland/sdk/components'

// What @dcl/ecs leaves out (js-sdk-toolchain scripts/protocol-buffer-generation): ids it does
// not expose, and the components the renderer appends to, which a scene never writes.
export const NON_EXPOSED = new Set([1097, 1200, 1201, 1202, 1203, 1206, 1226, 1500, 1501, 1504, 1505])
export const GROW_ONLY = new Set([
  'PointerEventsResult',
  'VideoEvent',
  'AvatarEmoteCommand',
  'AudioEvent',
  'TriggerAreaResult',
  'AssetLoadLoadingState',
  'ExplorerUiEventsResult',
  'ExplorerItemPurchaseResult'
])

export const snakeToPascal = (name) =>
  name
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
/** A field's or a oneof's name in TypeScript: ts-proto's `snakeToCamel` (`band_0` is `band0`). */
export function camel(name) {
  if (!name.includes('_')) return name
  const hasLowerCase = /[a-z]/.test(name)
  return name
    .split('_')
    .map((word, k) => {
      word = hasLowerCase ? word : word.toLowerCase()
      return k === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)
    })
    .join('')
}

/**
 * The protos, resolved, and the components a scene can write: { id, name, type } with the
 * name @dcl/ecs gives the component and its root message.
 */
export function loadProtos() {
  const root = new protobuf.Root()
  const loaded = new Set()
  const componentIds = new Map() // file name -> component id

  function load(relative) {
    if (loaded.has(relative)) return
    loaded.add(relative)
    let source = fs.readFileSync(path.join(PROTO, relative), 'utf8')
    const id = source.match(/option\s*\(\s*common\.ecs_component_id\s*\)\s*=\s*(\d+)\s*;/)
    if (id) componentIds.set(path.basename(relative, '.proto'), Number(id[1]))
    // the id option and its descriptor.proto extension are read above, not by protobufjs
    source = source
      .replace(/^\s*import\s+"google\/[^"]+";/gm, '')
      .replace(/^\s*import\s+"decentraland\/sdk\/components\/common\/id\.proto";/gm, '')
      .replace(/^\s*option\s*\(\s*common\.ecs_component_id\s*\)[^;]*;/gm, '')
    const parsed = protobuf.parse(source, root, { keepCase: true, alternateCommentMode: true })
    for (const imported of parsed.imports ?? []) load(imported)
    for (const imported of parsed.weakImports ?? []) load(imported)
  }

  const componentFiles = fs
    .readdirSync(path.join(PROTO, COMPONENTS))
    .filter((name) => name.endsWith('.proto'))
    .sort()
  for (const file of componentFiles) load(`${COMPONENTS}/${file}`)
  root.resolveAll()

  const components = []
  for (const file of componentFiles) {
    const base = path.basename(file, '.proto')
    const id = componentIds.get(base)
    if (id === undefined) continue
    const name = snakeToPascal(base)
    if (NON_EXPOSED.has(id) || GROW_ONLY.has(name)) continue
    components.push({ id, name, type: root.lookupType(`decentraland.sdk.components.PB${name}`) })
  }
  return { root, components }
}

/** A proto3 `optional` field: protobufjs puts it in a oneof of its own named after it. */
export const isSynthetic = (oneof) => !!oneof && oneof.name.startsWith('_') && oneof.fieldsArray.length === 1
