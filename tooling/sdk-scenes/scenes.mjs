import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export const home = import.meta.dirname
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
const parcel = /^(?:0|-?[1-9]\d*),(?:0|-?[1-9]\d*)$/

export function catalogue(root = join(home, 'scenes')) {
  const occupied = new Map()
  return readdirSync(root).sort().map(id => {
    const dir = join(root, id)
    const metadata = readJson(join(dir, 'scene.json'))
    const { base, parcels } = metadata.scene
    assert(parcel.test(base) && id.startsWith(base + '-') && /^[a-z0-9-]+$/.test(id.slice(base.length + 1)), id)
    assert(Array.isArray(parcels) && parcels.includes(base), id + ' must include its base')
    for (const tile of parcels) {
      assert(typeof tile === 'string' && parcel.test(tile), 'Invalid parcel in ' + id)
      assert(!occupied.has(tile), tile + ' claimed by ' + occupied.get(tile) + ' and ' + id)
      occupied.set(tile, id)
    }
    assert(/^bin\/[\w-]+\.js$/.test(metadata.main) && existsSync(join(dir, 'src/index.ts')), id)
    assert(!metadata.worldConfiguration && !metadata.sdkVersion, 'Deployment supplies the World and SDK for ' + id)
    return { id, dir, metadata }
  })
}

export function select(scenes, paths, event) {
  // Protocol/SDK pushes wait for their own successful Release, even when the scene also changed.
  const release = paths.some(path => /^library\/(js-sdk-toolchain|protocol)\//.test(path))
  if (event !== (release ? 'workflow_run' : 'push')) return []
  const ids = new Set(paths.map(path => /^tooling\/sdk-scenes\/scenes\/([^/]+)\//.exec(path)?.[1]))
  return scenes.filter(scene => ids.has(scene.id))
}

export function stage(scene, output, world, revision) {
  const dir = join(output, scene.id)
  mkdirSync(dir)
  for (const file of ['package.json', '.dclignore', 'tsconfig.json']) {
    copyFileSync(join(home, file), join(dir, file))
  }
  for (const file of ['src', 'assets', 'main.crdt']) {
    const from = join(scene.dir, file)
    if (existsSync(from)) cpSync(from, join(dir, file), { recursive: true })
  }
  symlinkSync(join(home, 'node_modules'), join(dir, 'node_modules'), 'junction')
  const requested = readJson(join(dir, 'package.json')).devDependencies['@dcl/sdk']
  const version = requested.replace(/^npm:@dcl-regenesislabs\/sdk@/, '')
  for (const name of ['sdk', 'sdk-commands']) {
    assert.equal(readJson(join(dir, 'node_modules/@dcl', name, 'package.json')).version, version)
  }
  writeJson(join(dir, 'scene.json'), {
    ...scene.metadata,
    worldConfiguration: { name: world },
    sdkVersion: version,
    sdkSceneRevision: revision,
    sdkTestScene: scene.id
  })
  return dir
}

export function build(dir) {
  execFileSync(process.execPath, [join(home, 'node_modules/@dcl/sdk-commands/dist/index.js'),
    'build', '--production', '--skip-install'], {
    cwd: dir, stdio: 'inherit', env: { ...process.env, DCL_DISABLE_ANALYTICS: 'true' }
  })
  assert(statSync(join(dir, readJson(join(dir, 'scene.json')).main)).size > 0)
}

export function releaseVersion(filename, revision) {
  const match = /^dcl-sdk-(\d+\.\d+\.\d+-\d+\.commit-([a-f0-9]{7,40}))\.tgz$/.exec(filename)
  assert(match && revision.startsWith(match[2]), 'Expected the SDK snapshot for ' + revision)
  return match[1]
}

export function worldUrl(world) {
  assert(/^[a-z0-9-]+\.dcl\.eth$/.test(world), 'Configure SDK_SCENES_WORLD with the dedicated mainnet NAME')
  return 'https://dcl.dev/worlds-content-server/world/' + world
}

// Check all occupied parcels. A changed footprint requires a deliberate migration.
export async function current(scene, world, request = fetch) {
  const coordinates = scene.metadata.scene.parcels
  const response = await request(worldUrl(world) + '/scenes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ coordinates }), signal: AbortSignal.timeout(15000)
  })
  assert(response.ok, 'World scene lookup failed with HTTP ' + response.status)
  const { scenes, total } = await response.json()
  if (total === 0 && scenes.length === 0) return null
  assert(total === 1 && scenes.length === 1, 'Overlapping deployments in ' + world)
  const entry = scenes[0]
  assert.deepEqual([...entry.parcels].sort(), [...coordinates].sort(), 'Occupied parcels differ')
  assert.equal(entry.entity.metadata.scene.base, scene.metadata.scene.base)
  assert.equal(entry.entity.metadata.sdkTestScene, scene.id, 'Refusing to overwrite an unmanaged scene')
  assert(entry.entity.metadata.sdkSceneRevision && entry.entity.metadata.sdkVersion, 'Missing deployment pin')
  return entry
}

export function receipt(scene, world, entry, revision, version) {
  const metadata = entry?.entity.metadata
  if (!metadata || metadata.sdkSceneRevision !== revision || metadata.sdkVersion !== version) return null
  assert(entry.entityId && entry.status === 'DEPLOYED')
  assert.equal(metadata.worldConfiguration.name, world)
  const url = new URL('https://dcl.dev/play/')
  url.searchParams.set('realm', worldUrl(world))
  url.searchParams.set('position', scene.metadata.scene.base)
  return { scene: scene.id, world, revision, version, entityId: entry.entityId, url: url.href }
}

export function chooseVersion({ releaseFiles, revision, existing, fallback }) {
  if (releaseFiles) {
    const sdks = releaseFiles.filter(file => /^dcl-sdk-\d/.test(file))
    assert.equal(sdks.length, 1, 'Expected exactly one SDK package')
    return releaseVersion(sdks[0], revision)
  }
  const version = existing ? existing.entity.metadata.sdkVersion : fallback
  assert(/^\d+\.\d+\.\d+(-\d+\.commit-[a-f0-9]{7,40})?$/.test(version), 'Missing exact SDK version')
  return version
}

// A retry after upload (for example, after a comment failure) must not create a second entity.
export async function publishIfNeeded(verify, upload, delay = wait) {
  const active = await verify()
  if (active) return active
  await upload()
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await delay(5000)
    const confirmed = await verify()
    if (confirmed) return confirmed
  }
  throw new Error('World did not confirm the expected scene revision and SDK')
}
