import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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

const mixed = files => files.some(file => /^library\/(js-sdk-toolchain|protocol)\//.test(file))
const touches = (files, scene) => files.some(file => file.startsWith('tooling/sdk-scenes/scenes/' + scene.id + '/'))

// Runs arrive newest first. A successful release also covers preceding failed
// or cancelled releases, back to the previous success.
export function* covered(releases, callback) {
  let found = false
  for (const release of releases) {
    if (release.id === callback.id) found = true
    else if (found && release.conclusion === 'success') break
    if (found) yield release.head_sha
  }
  assert(found, 'Missing release callback in Actions history')
}

export function candidates(scenes, files, callback) {
  return mixed(files) === Boolean(callback) ? scenes.filter(scene => touches(files, scene)) : []
}

// The live revision already accounts for all earlier SDK changes. Never
// recompute its pin from the current outcome of a rerun.
export function schedule(scene, pushes, releases, event, changed, active, introduced) {
  let source
  const callback = event.workflow_run
  for (const push of pushes) {
    const sha = push.head_sha
    if (sha === active?.sdkSceneRevision) {
      source ??= sha
      break
    }
    const files = changed(push)
    if (!touches(files, scene)) continue
    source ??= sha
    if (!callback && source !== event.after) return
    if (mixed(files)) {
      let success
      for (const release of releases) {
        if (release.conclusion === 'success') success = release
        if (release.head_sha !== sha) continue
        if (!success) {
          console.log('Waiting for a successful SDK release for ' + scene.id + ' at ' + sha)
          return
        }
        if (callback && success.id !== callback.id) return
        return { scene, source, mixed: sha, release: success }
      }
      throw new Error('No SDK release run found for ' + sha)
    }
    if (!active && introduced(push, scene)) break
  }
  if (!source || (!callback && source !== event.after)) return
  if (callback && active?.sdkReleaseRevision !== callback.head_sha) return
  return { scene, source }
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
  // Local SDK PR previews use the aliases documented in library/js-sdk-toolchain/README.md.
  const version = requested.replace(/^npm:@dcl-regenesislabs\/sdk@/, '')
  for (const name of ['sdk', 'sdk-commands']) {
    assert.equal(readJson(join(dir, 'node_modules/@dcl', name, 'package.json')).version, version)
  }
  writeJson(join(dir, 'scene.json'), {
    ...scene.metadata,
    worldConfiguration: { name: world },
    sdkVersion: pin.version ?? version,
    sdkReleaseRevision: pin.sdkRevision,
    sdkReleaseIntegrity: pin.integrity,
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

const packages = ['sdk', 'sdk-commands', 'ecs', 'js-runtime', 'react-ecs']

export function releaseIntegrity(dir, version) {
  return packages.map(name => {
    const bytes = readFileSync(join(dir, 'dcl-' + name + '-' + version + '.tgz'))
    return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  })
}

// Snapshot checksums travel with the live pin after the release artifact expires.
export function snapshotIntegrity(version, revision, integrity) {
  if (!revision && !/-\d+\.commit-/.test(version)) return
  assert(typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision), 'Missing SDK release revision')
  releaseVersion('dcl-sdk-' + version + '.tgz', revision)
  assert(Array.isArray(integrity) && integrity.length === packages.length &&
    integrity.every(hash => typeof hash === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(hash)),
    'Missing or invalid SDK release checksums')
  return integrity
}

// Check pnpm 12's generated package records before installing or running the CLI.
export function verifyRelease(lock, version, integrity) {
  assert.equal(integrity.length, packages.length)
  for (const [index, name] of packages.entries()) {
    const id = '@dcl/' + name + '@' + version
    const record = "  '" + id + "':\n    resolution: {integrity: " + integrity[index] + '}'
    assert(lock.includes(record), 'Lockfile differs from release for ' + id)
  }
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
  if (!response.ok) {
    await response.body?.cancel()
    assert.fail('World scene lookup failed with HTTP ' + response.status)
  }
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

export function receipt(scene, world, entry, revision, version, pin) {
  const metadata = entry?.entity.metadata
  if (!metadata || metadata.sdkSceneRevision !== revision || metadata.sdkVersion !== version) return null
  if (pin) {
    assert.equal(metadata.sdkReleaseRevision, pin.sdkReleaseRevision)
    assert.deepEqual(metadata.sdkReleaseIntegrity, pin.sdkReleaseIntegrity)
  }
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
  const active = await verify(true)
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
