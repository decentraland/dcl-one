import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { catalogue, chooseVersion, current, publishIfNeeded, receipt, releaseVersion, schedule, worldUrl } from './scenes.mjs'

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
const candidates = [scene, { id: '8,9-untouched' }]

test('only changed scenes deploy and a mixed push waits for its own release', () => {
  assert.deepEqual(schedule(candidates, [a], [a], { after: 'a' }, changed), [])
  assert.deepEqual(schedule(candidates, [a], [a], { workflow_run: a }, changed),
    [{ scene, source: 'a', mixed: 'a', release: a }])
  assert.deepEqual(schedule(candidates, [b], [], { after: 'b' }, changed),
    [{ scene, source: 'b', mixed: undefined, release: undefined }])
  assert.deepEqual(schedule(candidates, [a], [b, a], { workflow_run: b }, changed), [])
  assert.deepEqual(schedule(candidates, [b], [], { after: 'b' }, () => ['tooling/sdk-scenes/scenes/1,0-deleted/scene.json']), [])
})

test('a replacement SDK-only release recovers a cancelled scene push exactly once', () => {
  const later = { head_sha: 'c', id: 3, conclusion: 'success' }
  const releases = [later, b, { ...a, conclusion: 'cancelled' }]
  assert.deepEqual(schedule(candidates, [a], releases, { workflow_run: b }, changed),
    [{ scene, source: 'a', mixed: 'a', release: b }])
  assert.deepEqual(schedule(candidates, [a], releases, { workflow_run: later }, changed), [])
})

test('a later scene edit waits for the mixed push, then uses its SDK in either event order', () => {
  const plan = (event, release) => schedule(candidates, [b, a], [release], event, changed)
  assert.deepEqual(plan({ after: 'b' }, { ...a, conclusion: null }), [])
  const expected = [{ scene, source: 'b', mixed: 'a', release: a }]
  assert.deepEqual(plan({ workflow_run: a }, a), expected)
  assert.deepEqual(plan({ after: 'b' }, a), expected)
  assert.deepEqual(schedule(candidates, [b, a], [b, a], { workflow_run: a }, changed), [])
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
  await assert.rejects(current(scene, world, async () => new Response('', { status: 503 })), /503/)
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
