#!/usr/bin/env node
// Writes `track-geometry.json`: every collider of the Locomotion Track and the path of each of its moving platforms, as
// the scene's own source builds them. The rig stands its player on them (`replication_sim/scenery.rs`), so the numbers have
// one source, the scene's (`scenes/20,40-locomotion-track` of github.com/decentraland/sdk7-test-scenes).
//
//   node track-geometry.mjs <scene folder>            write the file
//   node track-geometry.mjs <scene folder> --check    fail when the scene builds something else than the file has
//
// The scene is bundled with the SDK packages of `movement-scene` (`pnpm install` there first) and its set-up runs in
// node; the platforms are then stepped through their loops on a clock of the script's own, one millisecond at a time.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const MOVEMENT_SCENE = resolve(HERE, '../../movement-scene')
const FILE = join(HERE, 'track-geometry.json')
const REPOSITORY = 'https://github.com/decentraland/sdk7-test-scenes'
// longer than any platform's loop
const LONGEST_LOOP_MS = 200_000

const [folder, flag] = process.argv.slice(2)
if (!folder || (flag !== undefined && flag !== '--check')) {
  console.error('usage: track-geometry.mjs <scene folder> [--check]')
  process.exit(2)
}
const scene = resolve(folder)
const git = (...args) => execFileSync('git', ['-C', scene, ...args], { encoding: 'utf8' }).trim()

const near = (value) => Number(value.toFixed(5)) + 0
const base = JSON.parse(readFileSync(join(scene, 'scene.json'), 'utf8')).scene.base.split(',').map((n) => Number(n) * 16)
const world = ({ x, y, z }) => [near(x + base[0]), near(y), near(z + base[1])]
const size = ({ x, y, z }) => [near(x), near(y), near(z)]
const turn = ({ x, y, z, w }) => [near(x), near(y), near(z), near(w)]

async function build() {
  const { build } = createRequire(join(MOVEMENT_SCENE, 'package.json'))('esbuild')
  const out = mkdtempSync(join(tmpdir(), 'track-geometry-'))
  try {
    const outfile = join(out, 'track.cjs')
    await build({
      stdin: {
        contents: `
          export { engine, MeshCollider, Transform, Tween } from '@dcl/sdk/ecs'
          export { createCourse } from './course'
          export { createPlatforms } from './platforms'
          export { createSlideCourse } from './slide-course'`,
        resolveDir: join(scene, 'src'),
        loader: 'ts'
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'warning',
      tsconfigRaw: '{}',
      nodePaths: [join(MOVEMENT_SCENE, 'node_modules')]
    })
    return await geometry(createRequire(import.meta.url)(outfile))
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

async function geometry({ engine, MeshCollider, Transform, Tween, createCourse, createPlatforms, createSlideCourse }) {
  let now = 0
  Date.now = () => now
  createCourse()
  createSlideCourse()
  createPlatforms()
  await engine.update(0)

  const boxes = []
  const platforms = new Map()
  for (const [entity, collider] of engine.getEntitiesWith(MeshCollider)) {
    if (collider.mesh?.$case !== 'box') throw new Error(`entity ${entity} has a collider that is no box`)
    const at = Transform.get(entity)
    if (at.parent) throw new Error(`entity ${entity} has a parent`)
    const box = { at: world(at.position), size: size(at.scale) }
    if (Tween.getOrNull(entity)) platforms.set(entity, { ...box, turn: turn(at.rotation), legs: [], done: false })
    else boxes.push({ ...box, turn: turn(at.rotation) })
  }

  // a platform's loop ends where its first leg starts again
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (; now < LONGEST_LOOP_MS && [...platforms.values()].some((p) => !p.done); now++) {
    if (now > 0) await engine.update(0.001)
    for (const [entity, platform] of platforms) {
      const { legs } = platform
      const leg = legOf(Tween.get(entity), platform)
      if (platform.done || same(leg, legs.at(-1))) continue
      if (same(leg, legs[0])) platform.done = true
      else legs.push(leg)
    }
  }
  if ([...platforms.values()].some((p) => !p.done)) throw new Error(`a platform's loop is over ${LONGEST_LOOP_MS} ms`)
  return {
    boxes,
    platforms: [...platforms.values()].map(({ size, legs }) => ({
      size,
      every_ms: near(legs.reduce((sum, leg) => sum + leg.ms, 0)),
      legs
    }))
  }
}

function legOf({ mode, duration, easingFunction }, platform) {
  if (easingFunction !== 0) throw new Error('a platform eases its move')
  const ms = near(duration)
  if (mode?.$case === 'move') {
    const [from, to] = [mode.move.start, mode.move.end].map(world)
    return { ms, from, to, turn_from: platform.turn, turn_to: platform.turn }
  }
  if (mode?.$case === 'rotate') {
    const [from, to] = [mode.rotate.start, mode.rotate.end].map(turn)
    return { ms, from: platform.at, to: platform.at, turn_from: from, turn_to: to }
  }
  throw new Error(`a platform moves by a \`${mode?.$case}\` tween`)
}

// one collider or leg a line
function print({ boxes, platforms }, commit) {
  const row = (value) => JSON.stringify(value)
  const list = (values, indent) => values.map((value) => `${indent}${row(value)}`).join(',\n')
  const platform = ({ size, every_ms, legs }) =>
    `    {\n      "size": ${row(size)}, "every_ms": ${every_ms},\n      "legs": [\n${list(legs, '        ')}\n      ]\n    }`
  return `{
  "about": "The Locomotion Track's colliders, world metres, z north: written by track-geometry.mjs from the scene's source",
  "scene": ${row({ repository: REPOSITORY, commit, path: git('rev-parse', '--show-prefix').replace(/\/$/, '') })},
  "boxes": [\n${list(boxes, '    ')}\n  ],
  "platforms": [\n${platforms.map(platform).join(',\n')}\n  ]
}\n`
}

const built = await build()
if (flag === '--check') {
  const { boxes, platforms } = JSON.parse(readFileSync(FILE, 'utf8'))
  if (JSON.stringify({ boxes, platforms }) !== JSON.stringify(built)) {
    console.error('the scene builds other colliders than track-geometry.json has: write it again')
    process.exit(1)
  }
  console.log(`${boxes.length} boxes and ${platforms.length} platforms, as the scene builds them`)
} else {
  if (git('status', '--porcelain', '--', 'src', 'scene.json')) throw new Error('the scene has uncommitted changes: the file names its commit')
  writeFileSync(FILE, print(built, git('rev-parse', 'HEAD')))
  console.log(`${FILE}: ${built.boxes.length} boxes, ${built.platforms.length} platforms`)
}
