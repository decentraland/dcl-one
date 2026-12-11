#!/usr/bin/env node
// Generates src/generated/components.ts from the SDK components of library/protocol (linked as
// @dcl/protocol): for each component its id, the TypeScript types of its message and an encoder
// that writes the bytes @dcl/ecs's ts-proto encoder writes. Every component is a
// `/* @__PURE__ */` definition, so a bundle keeps only the components and encoders it uses.
//
//   node codegen/generate.mjs
//
// The output is not checked in: `tiny-sdk7 build` and the tests write it when it is missing.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { protobuf, loadProtos, camel, isSynthetic } from './protos.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'src/generated')

// The order @dcl/sdk sends a tick's components in: the order its engine defines them, which is
// the order the bundle's modules first call each component's definition. For a scene that
// imports components from '@dcl/sdk/ecs' and uses no SDK system (all this package can be
// compared with), that is:
// - Transform, with the engine;
// - the components of the SDK code that always runs: the tween system, the check that a
//   PointerEvents entity has a collider, the UI renderer;
// - the components the scene imports from components/generated/global.gen.ts of @dcl/ecs, in its
//   order (the players module defines AvatarBase, PlayerIdentityData and RealmInfo earlier, but
//   only in a bundle whose scene does not import them, and then this package sends none of them);
// - the ones the index.ts of @dcl/ecs defines itself, in its order.
// A scene that uses an SDK system (raycasts, input, video events) gets that system's components
// defined earlier; this package has no systems. test/stream.test.ts holds this order to a scene
// of every component built with @dcl/sdk.
const SEND_ORDER = [
  'Transform',
  'Tween',
  'TweenState',
  'TweenSequence',
  'PointerEvents',
  'MeshCollider',
  'GltfContainer',
  'UiTransform',
  // global.gen.ts
  'AssetLoad',
  'AvatarAttach',
  'AvatarBase',
  'AvatarLocomotionSettings',
  'AvatarModifierArea',
  'AvatarNametag',
  'Billboard',
  'CameraLayer',
  'CameraLayers',
  'CameraMode',
  'CameraModeArea',
  'EngineInfo',
  'EnvironmentFog',
  'GltfContainerLoadingState',
  'GltfNodeModifiers',
  'MainCamera',
  'NftShape',
  'PhysicsCombinedForce',
  'PhysicsCombinedImpulse',
  'PlayerIdentityData',
  'PointerLock',
  'PrimaryPointerInfo',
  'Raycast',
  'RaycastResult',
  'RealmInfo',
  'Skybox',
  'SkyboxTime',
  'Sun',
  'TextShape',
  'TextureCamera',
  'UiBackground',
  'UiCanvasInformation',
  'UiDropdown',
  'UiDropdownResult',
  'UiInput',
  'UiInputBinding',
  'UiInputResult',
  'UiText',
  'VideoPlayer',
  'VisibilityComponent',
  // index.ts
  'Animator',
  'AudioSource',
  'AudioAnalysis',
  'AudioStream',
  'Material',
  'MeshRenderer',
  'AvatarShape',
  'AvatarEquippedData',
  'VirtualCamera',
  'InputModifier',
  'LightSource',
  'TriggerArea',
  'ParticleSystem',
  'TouchScreenControls'
]

const { root, components } = loadProtos()

// --- names ------------------------------------------------------------------------------------

// ts-proto's names: a nested type is its parents' names joined with `_`, without the package.
function tsName(type) {
  const parts = [type.name]
  for (let parent = type.parent; parent && !(parent instanceof protobuf.Root); parent = parent.parent) {
    if (parent instanceof protobuf.Type) parts.unshift(parent.name)
    else break
  }
  return parts.join('_')
}

const names = new Map() // ts name -> full name
function nameOf(type) {
  const name = tsName(type)
  const full = type.fullName
  const known = names.get(name)
  if (known && known !== full) throw new Error(`${name} names both ${known} and ${full}`)
  names.set(name, full)
  return name
}

// --- what to generate --------------------------------------------------------------------------

const types = new Map() // full name -> Type, the messages to generate
const enums = new Map() // full name -> Enum
function visit(type) {
  if (types.has(type.fullName)) return
  types.set(type.fullName, type)
  for (const field of type.fieldsArray) {
    if (field.map) throw new Error(`${type.fullName}.${field.name}: map fields are not supported`)
    const resolved = field.resolvedType
    if (resolved instanceof protobuf.Type) visit(resolved)
    else if (resolved instanceof protobuf.Enum) enums.set(resolved.fullName, resolved)
  }
}
for (const component of components) visit(component.type)
// every enum of the protos too, as ts-proto writes them (ColliderLayer is no field's type):
// a `const enum` costs a bundle nothing
;(function enumsOf(namespace) {
  for (const nested of namespace.nestedArray) {
    if (nested instanceof protobuf.Enum) enums.set(nested.fullName, nested)
    else if (nested instanceof protobuf.Namespace) enumsOf(nested)
  }
})(root)

// --- emit -------------------------------------------------------------------------------------

const SCALARS = {
  double: { ts: 'number', write: 'd', wire: 1, zero: '0' },
  float: { ts: 'number', write: 'f', wire: 5, zero: '0' },
  int32: { ts: 'number', write: 'i', wire: 0, zero: '0' },
  uint32: { ts: 'number', write: 'v', wire: 0, zero: '0' },
  sint32: { ts: 'number', write: 'z', wire: 0, zero: '0' },
  fixed32: { ts: 'number', write: 'x32', wire: 5, zero: '0' },
  sfixed32: { ts: 'number', write: 'x32', wire: 5, zero: '0' },
  int64: { ts: 'number', write: 'l', wire: 0, zero: '0' },
  uint64: { ts: 'number', write: 'l', wire: 0, zero: '0' },
  sint64: { ts: 'number', write: 'zl', wire: 0, zero: '0' },
  fixed64: { ts: 'number', write: 'x64', wire: 1, zero: '0' },
  sfixed64: { ts: 'number', write: 'x64', wire: 1, zero: '0' },
  bool: { ts: 'boolean', write: 'bool', wire: 0, zero: 'false' },
  string: { ts: 'string', write: 's', wire: 2, zero: '""' },
  bytes: { ts: 'Uint8Array', write: 'b', wire: 2, zero: null }
}

function doc(comment, indent = '') {
  if (!comment) return ''
  const lines = comment.trim().replace(/\*\//g, '*\\/').split('\n')
  return `${indent}/** ${lines.join(`\n${indent} * `)} */\n`
}

function fieldKind(field) {
  const resolved = field.resolvedType
  if (resolved instanceof protobuf.Type) return { kind: 'message', ts: nameOf(resolved), encoder: `e${nameOf(resolved)}` }
  if (resolved instanceof protobuf.Enum) return { kind: 'enum', ts: nameOf(resolved), write: 'i', wire: 0 }
  const scalar = SCALARS[field.type]
  if (!scalar) throw new Error(`unknown type ${field.type}`)
  return { kind: 'scalar', ...scalar }
}

const tag = (field, wire) => (field.id << 3) | wire

// the statements that write `value` (an expression) of one field
function writeValue(field, kind, value) {
  if (kind.kind === 'message') return `m(${kind.encoder}, ${value})`
  if (kind.write === 'bool') return `v(${value} ? 1 : 0)`
  return `${kind.write}(${value})`
}

function emitEncoder(type) {
  const name = nameOf(type)
  const lines = []
  const doneOneofs = new Set()
  for (const field of type.fieldsArray) {
    const kind = fieldKind(field)
    const prop = `m_.${camel(field.name)}`
    const oneof = field.partOf
    if (oneof && !isSynthetic(oneof)) {
      if (doneOneofs.has(oneof)) continue
      doneOneofs.add(oneof)
      const key = camel(oneof.name)
      lines.push(`  switch (m_.${key}?.$case) {`)
      for (const member of oneof.fieldsArray) {
        const memberKind = fieldKind(member)
        const wire = memberKind.kind === 'message' ? 2 : memberKind.wire
        lines.push(
          `    case ${JSON.stringify(camel(member.name))}: v(${tag(member, wire)}); ${writeValue(member, memberKind, `m_.${key}.${camel(member.name)}`)}; break`
        )
      }
      lines.push('  }')
      continue
    }
    if (field.repeated) {
      const packable = kind.kind === 'enum' || (kind.kind === 'scalar' && kind.wire !== 2)
      if (packable && field.options?.packed !== false) {
        // ts-proto writes a packed field even when it is empty
        lines.push(`  v(${tag(field, 2)}); m((a: ${kind.ts}[]) => { for (const x of a) ${writeValue(field, kind, 'x')} }, ${prop} ?? [])`)
      } else {
        const wire = kind.kind === 'message' ? 2 : kind.wire
        lines.push(`  for (const x of ${prop} ?? []) { v(${tag(field, wire)}); ${writeValue(field, kind, 'x')} }`)
      }
      continue
    }
    const wire = kind.kind === 'message' ? 2 : kind.wire
    let condition
    if (isSynthetic(oneof) || kind.kind === 'message') condition = `${prop} !== undefined`
    else if (kind.kind === 'enum') condition = `${prop} !== undefined && ${prop} !== 0`
    else if (kind.write === 'bool') condition = `${prop} === true`
    else if (field.type === 'bytes') condition = `${prop} !== undefined && ${prop}.length !== 0`
    else condition = `${prop} !== undefined && ${prop} !== ${kind.zero}`
    lines.push(`  if (${condition}) { v(${tag(field, wire)}); ${writeValue(field, kind, prop)} }`)
  }
  const param = lines.length ? 'm_' : '_m'
  return `function e${name}(${param}: ${name}): void {\n${lines.join('\n')}\n}\n`
}

function emitInterface(type) {
  const name = nameOf(type)
  const lines = []
  const doneOneofs = new Set()
  for (const field of type.fieldsArray) {
    const kind = fieldKind(field)
    const oneof = field.partOf
    if (oneof && !isSynthetic(oneof)) {
      if (doneOneofs.has(oneof)) continue
      doneOneofs.add(oneof)
      const cases = oneof.fieldsArray.map((member) => {
        const memberKind = fieldKind(member)
        return `{ $case: ${JSON.stringify(camel(member.name))}; ${camel(member.name)}: ${memberKind.ts} }`
      })
      lines.push(`${doc(oneof.comment, '  ')}  ${camel(oneof.name)}?: ${cases.join(' | ')} | undefined`)
      continue
    }
    const ts = field.repeated ? `${kind.ts}[]` : kind.ts
    lines.push(`${doc(field.comment, '  ')}  ${camel(field.name)}?: ${ts} | undefined`)
  }
  return `${doc(type.comment)}export interface ${name} {\n${lines.join('\n')}\n}\n`
}

function emitEnum(type) {
  const values = Object.entries(type.values).map(
    ([key, value]) => `${doc(type.comments?.[key], '  ')}  ${key} = ${value}`
  )
  return `${doc(type.comment)}export const enum ${nameOf(type)} {\n${values.join(',\n')}\n}\n`
}

const rank = (name) => {
  const at = SEND_ORDER.indexOf(name)
  if (at < 0) throw new Error(`${name} has no place in SEND_ORDER: add it where @dcl/sdk defines it`)
  return at
}

const header = `// GENERATED by codegen/generate.mjs from library/protocol. Do not edit.\n`
const parts = [
  header,
  `/* eslint-disable */\nimport { defineComponent, type Component } from '../core'\nimport { v, i, z, l, zl, f, d, x32, x64, s, b, m } from '../pb'\n`
]
for (const type of [...enums.values()].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))) parts.push(emitEnum(type))
for (const type of [...types.values()].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))) {
  parts.push(emitInterface(type))
  parts.push(emitEncoder(type))
}
for (const { id, name, type } of components) {
  parts.push(
    `${doc(type.comment)}export const ${name}: Component<PB${name}> = /* @__PURE__ */ defineComponent<PB${name}>(${id}, ${rank(name)}, ePB${name})\n`
  )
}

const files = {
  'components.ts': parts.join('\n'),
  'order.ts': `${header}\n/** The place of TouchScreenControls in the order @dcl/sdk sends components in. */\nexport const TOUCH_SCREEN_CONTROLS_RANK = ${rank('TouchScreenControls')}\n\n/** The place of Transform. */\nexport const TRANSFORM_RANK = ${SEND_ORDER.indexOf('Transform')}\n`
}

fs.mkdirSync(OUT, { recursive: true })
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(OUT, name), content)
console.log(`src/generated: ${components.length} components, ${types.size} messages, ${enums.size} enums`)
