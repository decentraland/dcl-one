import assert from 'node:assert/strict'
import { test } from 'node:test'
import { messageIds, serveSegmentStub } from '../driver/segment-stub.ts'

const post = (url: string, body: string) => fetch(url, { method: 'POST', body })

test('messageIds reads a batch, a list of batches and events without an ID', () => {
  const batch = { batch: [{ messageId: 'a' }, {}, { messageId: 'b' }], writeKey: 'k' }
  assert.deepEqual(messageIds(batch), ['a', 'b'])
  assert.deepEqual(messageIds([batch, { batch: [{ messageId: 'c' }] }]), ['a', 'b', 'c'])
  assert.deepEqual(messageIds({}), [])
})

test('the stub answers its status and keeps the IDs by run', async () => {
  const stub = await serveSegmentStub(0)
  try {
    const batch = new URL('/v1/batch', stub.url).href
    const body = JSON.stringify({ writeKey: 'k', batch: [{ messageId: 'a' }] })
    stub.status = 503
    assert.equal((await post(batch, body)).status, 503)
    assert.equal(stub.accepted('a'), 0)
    stub.run = 2
    stub.status = 200
    await post(batch, body)
    await post(batch, body)
    assert.equal(stub.accepted('a'), 2)
    assert.deepEqual([...stub.ids(1, 503)], ['a'])
    assert.deepEqual([...stub.ids(1, 200)], [])
    assert.deepEqual([...stub.ids(2)], ['a'])
    assert.ok(!JSON.stringify(stub.requests).includes('writeKey'))
    await post(batch, 'not JSON')
    await post(new URL('/v1/track', stub.url).href, '{}')
    assert.deepEqual(stub.unexpected, ['run 2 POST /v1/batch', 'run 2 POST /v1/track'])
  } finally {
    await stub.close()
  }
})
