import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readToken, serveBuilderStub, type StubItem } from '../driver/builder-stub.ts'

const COLLECTION = '0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
const HAT: StubItem = {
  id: '11111111-2222-4333-8444-555555555555',
  name: 'Hat',
  type: 'wearable',
  category: 'hat',
  files: { 'model.glb': Buffer.from('glb') },
  mainFile: 'model.glb'
}

/** A token of the grant layout for `collection`, issued `ago` seconds ago for 600 seconds. */
function token(collection: string, ago = 0, kind = 1): string {
  const bytes = Buffer.alloc(200)
  bytes[0] = kind
  Buffer.from(collection.replaceAll('-', ''), 'hex').copy(bytes, 2)
  bytes.writeUInt32BE(Math.floor(Date.now() / 1000) - ago, 18)
  bytes.writeUInt16BE(600, 22)
  return bytes.toString('base64url')
}

const status = async (url: string): Promise<number> => {
  const res = await fetch(url)
  await res.body?.cancel()
  return res.status
}

const message = async (url: string): Promise<string> => ((await (await fetch(url)).json()) as { data: { message: string } }).data.message

test('the builder stub reads a token as the node does', () => {
  // the builder's compact-lowercase vector
  const vector =
    'AQBbfjwan0JNjrahDC0-T1pra0nSAAJYGefjdufCE7fn5-Rsxwpd0Iba_yr38uMDyG3Kx9ceM4cnvqrMeRPSuvUqdXrfk3pbHeieMBxXDj0WtlIS2MAlwf3yhZesPdYnKJQ3Qa-HPCdtKrpmHN9odmYfqLsxz1m1Al0I3wkK6mNf-Xxup-68u9LCLD-eFApIAprsqVPC-fCHhIbRNYJfN_z6mS0ZrrmMa59OZcAcGDIwMjctMDItMTRUMDg6MDA6MDAuMDAwWg'
  assert.deepEqual(readToken(vector), { collection: '5b7e3c1a-9f42-4d8e-b6a1-0c2d3e4f5a6b', expires: 1_800_000_600 })
  assert.equal(readToken(token(COLLECTION, 0, 3)), null)
  assert.equal(readToken('e2e.payload'), null)
  assert.equal(readToken('A'.repeat(577)), null)
})

test('the builder stub lists, checks access and serves files as a builder serving preview grants does', async () => {
  const stub = await serveBuilderStub(0, { dateSkewSeconds: 120 })
  try {
    stub.collection(COLLECTION, [HAT])
    const listing = (await (await fetch(`${stub.url}/v1/collections/${COLLECTION}/items`)).json()) as {
      data: Array<{ id: string; contents: Record<string, string>; data: { representations: unknown[] } }>
    }
    assert.equal(listing.data[0]?.id, HAT.id)
    assert.equal(listing.data[0]?.data.representations.length, 2)
    const hash = listing.data[0]?.contents['model.glb']
    assert.match(hash ?? '', /^[A-Za-z0-9]+$/)

    const access = await fetch(`${stub.url}/v1/collections/${COLLECTION}/preview-access`)
    assert.equal(access.status, 200)
    assert.deepEqual(await access.json(), { ok: true, data: { collectionId: COLLECTION } })
    const ahead = Date.parse(access.headers.get('date') ?? '') - Date.now()
    assert.ok(ahead > 100_000 && ahead < 140_000, `${ahead}`)

    const file = (t: string) => `${stub.url}/v1/storage/preview/${t}/contents/${hash}`
    const first = token(COLLECTION)
    const served = await fetch(file(first))
    assert.equal(served.status, 200)
    assert.equal(Buffer.from(await served.arrayBuffer()).toString(), 'glb')
    assert.ok(stub.servedHashes.has(hash ?? ''))
    assert.equal(await message(file(token(COLLECTION, 900))), 'Expired grant')
    assert.equal(await message(file(token(HAT.id))), 'Invalid grant')
    assert.equal(await status(`${stub.url}/v1/storage/preview/${first}/contents/0`), 404)
    assert.equal(stub.tokens.get(COLLECTION)?.size, 2)

    stub.refuseGrants('expired')
    assert.equal(await message(file(first)), 'Expired grant', 'a token seen before')
    assert.equal(await message(file(token(COLLECTION, -5))), 'Expired grant', 'the next new token')
    const fresh = token(COLLECTION, -9)
    assert.equal(await status(file(fresh)), 200, 'a token after it reads')
    stub.refuseGrants('invalid')
    assert.equal(await message(file(fresh)), 'Invalid grant')

    stub.collection(COLLECTION, 403)
    assert.equal(await status(`${stub.url}/v1/collections/${COLLECTION}/items`), 403)
    assert.equal(await status(`${stub.url}/v1/collections/${COLLECTION}/preview-access`), 403)
    assert.equal(await status(`${stub.url}/v1/collections/${HAT.id}/items`), 404)
    assert.ok(stub.requests.every((r) => !r.signed))
  } finally {
    await stub.close()
  }
})

test('the builder stub expires the next new token read', async () => {
  const stub = await serveBuilderStub(0)
  try {
    stub.collection(COLLECTION, [HAT])
    stub.refuseGrants('expired')
    const first = `${stub.url}/v1/storage/preview/${token(COLLECTION)}/contents/0`
    assert.equal(await message(first), 'Expired grant')
    assert.equal(await message(first), 'Expired grant')
    assert.equal(await status(`${stub.url}/v1/storage/preview/${token(COLLECTION, -1)}/contents/0`), 404)
    assert.equal(stub.tokens.get(COLLECTION)?.size, 2)
  } finally {
    await stub.close()
  }
})
