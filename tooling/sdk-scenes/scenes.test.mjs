import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidates, catalogue, chooseVersion, covered, current, home, publishIfNeeded, receipt, releaseIntegrity, releaseVersion, schedule, snapshotIntegrity, verifyRelease, worldUrl } from './scenes.mjs'

const scene = { id: '3,-2-example', metadata: { scene: { base: '3,-2', parcels: ['3,-2', '4,-2'] } } }
const world = 'test.dcl.eth'
const revision = 'ab30198'.padEnd(40, '0')
const version = '7.36.0-456.commit-ab30198'
const entry = {
  entityId: 'fixture', status: 'DEPLOYED', parcels: ['4,-2', '3,-2'],
  entity: { metadata: {
    ...scene.metadata, sdkSceneRevision: revision, sdkTestScene: scene.id,
    sdkVersion: version, worldConfiguration: { name: world }
  } }
}

const edit = 'tooling/sdk-scenes/scenes/' + scene.id + '/src/index.ts'
const a = { head_sha: 'a', id: 1, conclusion: 'success' }
const b = { head_sha: 'b', id: 2, conclusion: 'success' }
const changed = push => push === a ? [edit, 'library/protocol/file'] : [edit]
const scenes = [scene, { id: '8,9-untouched' }]
const plan = (pushes, releases, event, active) => schedule(scene, pushes, releases, event, changed, active, () => false)

test('only changed scenes deploy and a mixed push waits for its own release', () => {
  assert.deepEqual(candidates(scenes, changed(a), false), [])
  assert.deepEqual(candidates(scenes, changed(a), true), [scene])
  assert.deepEqual(candidates(scenes, changed(b), false), [scene])
  assert.deepEqual(candidates(scenes, ['tooling/sdk-scenes/scenes/1,0-deleted/scene.json'], false), [])
  assert.deepEqual(plan([a], [a], { workflow_run: a }), { scene, source: 'a', mixed: 'a', release: a })
  assert.deepEqual(plan([b], [], { after: 'b' }), { scene, source: 'b' })
  assert.equal(plan([a], [b, a], { workflow_run: b }), undefined)
})

test('a replacement SDK-only release recovers a cancelled scene push exactly once', () => {
  const later = { head_sha: 'c', id: 3, conclusion: 'success' }
  const releases = [later, b, { ...a, conclusion: 'cancelled' }]
  assert.deepEqual([...covered(releases, b)], ['b', 'a'])
  assert.deepEqual([...covered(releases, later)], ['c'])
  assert.deepEqual(plan([a], releases, { workflow_run: b }), { scene, source: 'a', mixed: 'a', release: b })
  assert.equal(plan([a], releases, { workflow_run: later }), undefined)
})

test('a later scene edit waits for the mixed push, then uses its SDK in either event order', () => {
  assert.equal(plan([b, a], [{ ...a, conclusion: null }], { after: 'b' }), undefined)
  const expected = { scene, source: 'b', mixed: 'a', release: a }
  assert.deepEqual(plan([b, a], [a], { workflow_run: a }), expected)
  assert.deepEqual(plan([b, a], [a], { after: 'b' }), expected)
  assert.equal(schedule(scene, [b, a], [b, a], { workflow_run: a }, () => changed(a)), undefined)
})

test('an older successful release rerun never takes back a deployed replacement pin', () => {
  const active = { sdkSceneRevision: 'a', sdkReleaseRevision: 'b' }
  assert.equal(plan([a], [b, a], { workflow_run: a }, active), undefined)
  assert.deepEqual(plan([a], [b, a], { workflow_run: b }, active), { scene, source: 'a' })
  assert.deepEqual(plan([b, a], [b, a], { after: 'b' }, active), { scene, source: 'b' })
})

test('history stops at the active scene or its creation without reading older runs', () => {
  function* pushes() {
    yield b
    yield a
    assert.fail('unexpected page')
  }
  const files = push => {
    assert.equal(push, b)
    return [edit]
  }
  for (const active of [undefined, { sdkSceneRevision: 'a' }]) {
    assert.deepEqual(schedule(scene, pushes(), [], { after: 'b' }, files, active, () => true), { scene, source: 'b' })
  }
})

test('rejects collisions beyond a base parcel', t => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-scene-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const base of ['3,-2', '4,-2']) {
    const dir = join(root, base + '-example')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/index.ts'), '')
    writeFileSync(join(dir, 'scene.json'), JSON.stringify({
      main: 'bin/index.js', scene: { base, parcels: base === '3,-2' ? ['3,-2', '4,-2'] : [base] }
    }))
  }
  assert.throws(() => catalogue(root), /4,-2 claimed/)
})

test('uses the published SDK snapshot for the exact source revision', () => {
  assert.equal(releaseVersion('dcl-sdk-' + version + '.tgz', revision), version)
  for (const bad of ['dcl-sdk-' + version.replace('ab30198', 'abc1234') + '.tgz',
    'dcl-sdk-commands-' + version + '.tgz', 'dcl-sdk-next.tgz', undefined]) {
    assert.throws(() => releaseVersion(bad, revision))
  }
})

test('checks every occupied parcel before deploying', async () => {
  const lookup = scenes => current(scene, world, async (url, options) => {
    assert.equal(url, 'https://dcl.dev/worlds-content-server/world/test.dcl.eth/scenes')
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(options.body), { coordinates: ['3,-2', '4,-2'] })
    return Response.json({ total: scenes.length, scenes })
  })
  assert.equal(await lookup([]), null)
  assert.deepEqual(await lookup([entry]), entry)
  await assert.rejects(lookup([entry, entry]), /Overlapping/)
  await assert.rejects(lookup([{ ...entry, parcels: ['3,-2'] }]), /Occupied/)
  await assert.rejects(lookup([{ ...entry, entity: { metadata: scene.metadata } }]), /unmanaged/)
  let cancelled = false
  const body = new ReadableStream({ cancel() { cancelled = true } })
  await assert.rejects(current(scene, world, async () => new Response(body, { status: 503 })), /503/)
  assert.equal(cancelled, true)
  await assert.rejects(current(scene, world, async () => new Response(null, { status: 404 })), /404/)
  assert.throws(() => worldUrl('../example.dcl.eth'))
})

test('only a confirmed revision and version yield a parcel link', () => {
  assert.equal(receipt(scene, world, null, revision, version), null)
  assert.equal(receipt(scene, world, entry, 'old', version), null)
  assert.equal(receipt(scene, world, entry, revision, '7.35.1'), null)
  const result = receipt(scene, world, entry, revision, version)
  assert.equal(result.entityId, 'fixture')
  const url = new URL(result.url)
  assert.equal(url.origin + url.pathname, 'https://dcl.dev/play/')
  assert.equal(url.searchParams.get('realm'), worldUrl(world))
  assert.equal(url.searchParams.get('position'), '3,-2')
})

test('edits keep the active SDK and a broken release never falls back', () => {
  const args = { revision, fallback: '7.35.1' }
  assert.equal(chooseVersion(args), '7.35.1')
  assert.equal(chooseVersion({ ...args, existing: entry }), version)
  assert.equal(chooseVersion({ ...args, releaseFiles: ['dcl-sdk-' + version + '.tgz'] }), version)
  assert.throws(() => chooseVersion({ ...args, releaseFiles: [] }))
  assert.throws(() => chooseVersion({ ...args, fallback: 'next' }))
})

test('retries wait for the new entity and skip an already confirmed upload', async () => {
  let uploads = 0
  const upload = () => uploads++
  const results = [null, null, entry]
  assert.equal(await publishIfNeeded(() => results.shift(), upload, () => {}), entry)
  assert.equal(await publishIfNeeded(() => entry, upload), entry)
  assert.equal(uploads, 1)
  await assert.rejects(publishIfNeeded(() => null, upload, () => {}), /did not confirm/)
  assert.equal(uploads, 2)
})

test('exact prereleases are valid pins but tags, ranges and malformed versions are refused', () => {
  const pin = fallback => chooseVersion({ fallback })
  for (const version of ['7.36.0-rc.1', '7.36.0-alpha.3+build.1', '7.36.0']) assert.equal(pin(version), version)
  for (const bad of ['^7.36.0', 'rc', '01.0.0', '7.36.0-rc.01', '7.36.0-rc..1', '7.36.0-']) assert.throws(() => pin(bad))
})

test('lookup failures stop preflight, but confirmation retries without a second upload', async () => {
  let uploads = 0
  const upload = () => uploads++
  const error = () => { throw new Error('503') }
  await assert.rejects(publishIfNeeded(error, upload), /503/)
  assert.equal(uploads, 0)
  const reads = [() => null, error, () => entry]
  assert.equal(await publishIfNeeded(() => reads.shift()(), upload, () => {}), entry)
  assert.equal(uploads, 1)
  let count = 0
  await assert.rejects(publishIfNeeded(() => count++ ? error() : null, upload, () => {}), /503/)
  assert.equal(count, 7)
  assert.equal(uploads, 2)
})

test('pin and prepare keep the frozen signing CLI and reject a mismatched build', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-staging-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'runner')
  const project = join(dir, 'scenes', scene.id)
  const json = (path, value) => writeFileSync(path, JSON.stringify(value))
  const read = path => JSON.parse(readFileSync(path, 'utf8'))
  for (const file of ['publish.mjs', 'scenes.mjs', 'package.json', '.dclignore', 'tsconfig.json']) {
    copyFileSync(join(home, file), join(dir, file))
  }
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'src/index.ts'), '')
  json(join(project, 'scene.json'), { ...scene.metadata, main: 'bin/index.js' })
  const pkg = join(dir, 'package.json')
  const frozen = read(pkg)
  const integrity = Array(5).fill('sha512-' + Buffer.alloc(64).toString('base64'))
  const run = command => execFileSync(process.execPath, [join(dir, 'publish.mjs'), command], {
    stdio: 'pipe',
    env: { ...process.env, SCENE: scene.id, WORLD: world, RUNNER_TEMP: out, REVISION: revision,
      VERSION: version, SDK_REVISION: revision, INTEGRITY: JSON.stringify(integrity), GITHUB_OUTPUT: join(dir, 'outputs') }
  })
  run('pin')
  assert.equal(readFileSync(join(dir, 'outputs'), 'utf8'), 'resolve=true\n')
  assert.equal(read(pkg).devDependencies['@dcl/sdk'], version)
  const bundle = join(out, 'bundle')
  mkdirSync(join(bundle, 'bin'), { recursive: true })
  writeFileSync(join(bundle, 'bin/index.js'), 'throw new Error("must not run")')
  json(join(bundle, 'package.json'), frozen)
  assert.throws(() => run('prepare'), /Bundle SDK differs/)
  copyFileSync(pkg, join(bundle, 'package.json'))
  json(pkg, frozen)
  for (const [name, version] of Object.entries(frozen.devDependencies)) {
    const module = join(dir, 'node_modules', name)
    mkdirSync(module, { recursive: true })
    json(join(module, 'package.json'), { version })
  }
  run('prepare')
  const staged = join(out, scene.id)
  const metadata = read(join(staged, 'scene.json'))
  assert.equal(metadata.sdkVersion, version)
  assert.deepEqual(snapshotIntegrity(metadata.sdkVersion, metadata.sdkReleaseRevision, metadata.sdkReleaseIntegrity), integrity)
  assert.throws(() => snapshotIntegrity(version, revision, undefined), /checksums/)
  assert.throws(() => snapshotIntegrity(version, revision, ['wrong']), /checksums/)
  assert.throws(() => snapshotIntegrity(version, undefined, integrity), /revision/)
  assert.equal(snapshotIntegrity('7.35.1'), undefined)
  assert.throws(() => receipt(scene, world, entry, revision, version, metadata))
  assert(receipt(scene, world, { ...entry, entity: { metadata } }, revision, version, metadata))
  assert.deepEqual(read(join(staged, 'package.json')), frozen)
  assert.equal(readFileSync(join(staged, 'bin/index.js'), 'utf8'), 'throw new Error("must not run")')
})

test('the frozen install must match all five release tarballs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-pin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const packages = ['sdk', 'sdk-commands', 'ecs', 'js-runtime', 'react-ecs']
  const tar = name => join(dir, 'dcl-' + name + '-' + version + '.tgz')
  for (const name of packages) writeFileSync(tar(name), name)
  const hashes = releaseIntegrity(dir, version)
  const lock = packages.map((name, i) => "  '@dcl/" + name + '@' + version + "':\n    resolution: {integrity: " + hashes[i] + '}').join('\n')
  verifyRelease(lock, version, hashes)
  writeFileSync(tar('ecs'), 'different')
  assert.throws(() => verifyRelease(lock, version, releaseIntegrity(dir, version)), /@dcl\/ecs/)
})

test('the verifier accepts the committed pnpm lockfile and rejects a changed checksum', () => {
  const lock = readFileSync(join(home, 'pnpm-lock.yaml'), 'utf8')
  const version = JSON.parse(readFileSync(join(home, 'package.json'), 'utf8')).devDependencies['@dcl/sdk']
  const records = new Map()
  let name
  for (const line of lock.split('\n')) {
    if (/^  \S/.test(line)) name = line.trim().split(':')[0].replaceAll("'", '')
    const hash = /integrity:\s*(sha512-[A-Za-z0-9+/=]+)/.exec(line)
    if (hash) records.set(name, hash[1])
  }
  const hashes = ['sdk', 'sdk-commands', 'ecs', 'js-runtime', 'react-ecs'].map(name => records.get('@dcl/' + name + '@' + version))
  verifyRelease(lock, version, hashes)
  execFileSync(process.execPath, [join(home, 'publish.mjs'), 'verify'], {
    env: { ...process.env, VERSION: version, INTEGRITY: JSON.stringify(hashes) }
  })
  hashes[1] = hashes[0]
  assert.throws(() => verifyRelease(lock, version, hashes), /@dcl\/sdk-commands/)
})

test('a missing callback or missing release stops selection instead of using a fallback', () => {
  assert.throws(() => [...covered([b], a)], /Missing release callback/)
  assert.throws(() => plan([b, a], [b], { after: 'b' }), /No SDK release run found for a/)
})
