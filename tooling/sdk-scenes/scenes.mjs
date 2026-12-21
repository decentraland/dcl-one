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

// Both histories arrive newest first. Only mixed pushes need a release.
// A cancelled push belongs to the first successful release that includes it.
export function schedule(scenes, pushes, releases, event, changed) {
  const callback = event.workflow_run
  const owners = new Map()
  let success
  for (const release of releases) {
    if (release.conclusion === 'success') success = release
    owners.set(release.head_sha, success)
  }

  const touches = (push, scene) => changed(push).some(file => file.startsWith('tooling/sdk-scenes/scenes/' + scene.id + '/'))
  if (callback) {
    // An SDK-only release usually has no work. Avoid fetching unrelated push ranges.
    const affected = pushes.filter(push => owners.get(push.head_sha)?.id === callback.id)
    scenes = scenes.filter(scene => affected.some(push => touches(push, scene)))
  } else {
    const push = pushes.find(push => push.head_sha === event.after)
    assert(push, 'Scene push missing from Actions history')
    if (changed(push).some(file => /^library\/(js-sdk-toolchain|protocol)\//.test(file))) return []
    scenes = scenes.filter(scene => touches(push, scene))
  }

  const jobs = []
  for (const scene of scenes) {
    const mixed = pushes.find(push => owners.has(push.head_sha) && touches(push, scene))
    const release = mixed && owners.get(mixed.head_sha)
    if (mixed && !release) {
      console.log('Waiting for a successful SDK release for ' + scene.id + ' at ' + mixed.head_sha)
      continue
    }
    if (callback && release?.id !== callback.id) continue
    const source = pushes.find(push => touches(push, scene))?.head_sha
    if (!callback && source !== event.after) continue
    jobs.push({ scene, source, mixed: mixed?.head_sha, release })
  }
  return jobs
}

export function stage(scene, output, world, revision, pin = {}) {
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
    sdkVersion: pin.version ?? version,
    sdkReleaseRevision: pin.sdkRevision,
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
  const number = /^(0|[1-9]\d*)$/
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  assert(typeof version === 'string' && match && match.slice(1, 4).every(part => number.test(part)) &&
    (!match[4] || match[4].split('.').every(part => /[A-Za-z-]/.test(part) || number.test(part))), 'Missing exact SDK version')
  return version
}

// A retry after upload (for example, after a comment failure) must not create a second entity.
export async function publishIfNeeded(verify, upload, delay = wait) {
  const active = await verify()
  if (active) return active
  await upload()
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await delay(5000)
    try {
      const confirmed = await verify()
      if (confirmed) return confirmed
    } catch (error) {
      if (attempt === 5) throw error
    }
  }
  throw new Error('World did not confirm the expected scene revision and SDK')
}
