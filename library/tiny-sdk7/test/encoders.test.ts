// Every component's encoder against @dcl/ecs's: random values of each component, made from its
// proto, go through a component of this package (createOrReplace, then the tick's messages) and
// through @dcl/ecs's ts-proto encoder, and the bytes must be the same. A field a value leaves out
// is written as its default, as @dcl/ecs's `create()` does.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import { generate } from '../build.mjs'
import protobuf from 'protobufjs'
import { loadProtos, camel, isSynthetic } from '../codegen/protos.mjs'
import { messages } from './harness.ts'

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VALUES_PER_COMPONENT = 300
const SEED = Number(process.env.TINY_SDK7_SEED ?? 7)

// Bundles TypeScript (its `const enum`s) to a module this process can import.
async function bundle(contents: string, out: string) {
  await esbuild.build({
    stdin: { contents, resolveDir: PACKAGE, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    logLevel: 'error',
    plugins: [
      {
        name: 'system',
        setup(build) {
          build.onResolve({ filter: /^~system\// }, (args) => ({ path: args.path, namespace: 'system' }))
          build.onLoad({ filter: /.*/, namespace: 'system' }, () => ({
            contents: 'export const crdtSendToRenderer = async () => ({ data: [] })',
            loader: 'js'
          }))
        }
      }
    ]
  })
  return import(pathToFileURL(out).href)
}

// mulberry32
function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const STRINGS = ['', 'a', 'models/cube.glb', 'Sit', 'é', '日本語', '😀 emoji', '\ud800 lone surrogate', 'x'.repeat(200)]
const FLOATS = [0, 1, -1, 0.5, 1e-40, 3.4e38, -1234.5678, Infinity, -Infinity, 0.1]

/** A value of `type` for @dcl/ecs, and the same value as a scene of this package may write it. */
function makeValue(type: protobuf.Type, next: () => number, depth = 0): [any, any] {
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)]
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))

  function scalar(field: protobuf.Field): any {
    const resolved = field.resolvedType
    if (resolved instanceof protobuf.Enum) {
      const values = Object.values(resolved.values) as number[]
      return next() < 0.1 ? int(0, 300) : pick(values)
    }
    switch (field.type) {
      case 'double':
        return next() < 0.5 ? pick(FLOATS) : (next() - 0.5) * 1e6
      case 'float':
        return next() < 0.5 ? pick(FLOATS) : Math.fround((next() - 0.5) * 1e4)
      case 'int32':
      case 'sint32':
      case 'sfixed32':
        return next() < 0.3 ? int(-3, 3) : int(-0x80000000, 0x7fffffff)
      case 'uint32':
      case 'fixed32':
        return next() < 0.3 ? int(0, 300) : int(0, 0xffffffff)
      case 'int64':
      case 'sint64':
      case 'sfixed64':
        return next() < 0.3 ? int(-300, 300) : Math.floor((next() - 0.5) * 2 ** 53)
      case 'uint64':
      case 'fixed64':
        return next() < 0.3 ? int(0, 300) : Math.floor(next() * 2 ** 53)
      case 'bool':
        return next() < 0.5
      case 'string':
        return pick(STRINGS)
      case 'bytes':
        return Uint8Array.from({ length: int(0, 8) }, () => int(0, 255))
    }
    throw new Error(`no values for ${field.type}`)
  }

  const DEFAULTS: Record<string, unknown> = { bool: false, string: '', bytes: new Uint8Array() }
  const defaultOf = (field: protobuf.Field) =>
    field.resolvedType instanceof protobuf.Enum ? 0 : field.type in DEFAULTS ? DEFAULTS[field.type] : 0

  function single(field: protobuf.Field): [any, any] {
    if (field.resolvedType instanceof protobuf.Type) return makeValue(field.resolvedType, next, depth + 1)
    const value = scalar(field)
    return [value, value]
  }

  const ecs: any = {}
  const tiny: any = {}
  const doneOneofs = new Set<protobuf.OneOf>()
  for (const field of type.fieldsArray) {
    const oneof = field.partOf
    if (oneof && !isSynthetic(oneof)) {
      if (doneOneofs.has(oneof)) continue
      doneOneofs.add(oneof)
      if (next() < 0.25 || depth > 4) continue
      const member = pick(oneof.fieldsArray)
      const [a, b] = single(member)
      const key = camel(member.name)
      ecs[camel(oneof.name)] = { $case: key, [key]: a }
      tiny[camel(oneof.name)] = { $case: key, [key]: b }
      continue
    }
    const name = camel(field.name)
    if (field.repeated) {
      const length = depth > 4 ? 0 : pick([0, 0, 1, 2, 3, 5])
      const items = Array.from({ length }, () => single(field))
      ecs[name] = items.map(([a]) => a)
      if (length || next() < 0.5) tiny[name] = items.map(([, b]) => b)
      continue
    }
    const optional = isSynthetic(oneof) || field.resolvedType instanceof protobuf.Type
    if (optional) {
      if (next() < 0.35 || (depth > 4 && field.resolvedType instanceof protobuf.Type)) continue
      const [a, b] = single(field)
      ecs[name] = a
      tiny[name] = b
      continue
    }
    // a field ts-proto always has: its default sometimes, left out of the scene's value sometimes
    if (next() < 0.3) {
      ecs[name] = defaultOf(field)
      if (next() < 0.5) tiny[name] = defaultOf(field)
      continue
    }
    const [a, b] = single(field)
    ecs[name] = a
    tiny[name] = b
  }
  return [ecs, tiny]
}

test('every component encodes as @dcl/ecs encodes it', async () => {
  generate()
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-sdk7-encoders-'))
  try {
    const tiny = await bundle(
      `export * as components from './src/generated/components.ts'\nexport { engine, takeMessages } from './src/core.ts'`,
      path.join(scratch, 'tiny.mjs')
    )
    const { ecs } = await bundle(`export * as ecs from '@dcl/ecs'`, path.join(scratch, 'ecs.mjs'))

    const { components } = loadProtos()
    const entity = tiny.engine.addEntity()
    const next = random(SEED)
    let checked = 0
    for (const { id, name, type } of components) {
      const component = tiny.components[name]
      const reference = ecs[`PB${name}`]
      assert.ok(component, `${name} is not generated`)
      assert.ok(reference, `@dcl/ecs has no PB${name}`)
      assert.equal(component.componentId, id, name)
      for (let k = 0; k < VALUES_PER_COMPONENT; k++) {
        const [ecsValue, tinyValue] = makeValue(type, next)
        const expected = Buffer.from(reference.encode(ecsValue).finish())
        component.createOrReplace(entity, tinyValue)
        const sent = messages(tiny.takeMessages())
        assert.equal(sent.length, 1)
        const actual = Buffer.from(sent[0].data!)
        if (!actual.equals(expected)) {
          assert.fail(
            `${name} (seed ${SEED}, value ${k}): ${JSON.stringify(tinyValue)}\n` +
              `  @dcl/ecs:  ${expected.toString('hex')}\n  tiny-sdk7: ${actual.toString('hex')}`
          )
        }
        checked++
      }
      component.deleteFrom(entity)
      tiny.takeMessages()
    }
    assert.equal(checked, components.length * VALUES_PER_COMPONENT)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})
