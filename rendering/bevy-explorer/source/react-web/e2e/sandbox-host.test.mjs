import assert from 'node:assert/strict'
import { test } from 'node:test'

globalThis.self = globalThis
globalThis.location = { origin: 'https://example.com' }
// What the host loads before a worker: its wasm modules, and the rewrite's tables and library as text.
globalThis.fetch = async input => {
  const url = String(input)
  if (url.endsWith('.wasm')) {
    return new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
      headers: { 'Content-Type': 'application/wasm' },
    })
  }
  return url.includes('/pkg-rewrite/') ? new Response('') : new Response(null, { status: 404 })
}

const { createSandboxHost } = await import('../../deploy/web/engine/sandbox_host.js')

const serviceWorker = new EventTarget()
Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker } })

test('a sandbox retries on worker takeover and reports unresolved policy failure once', { timeout: 2000 }, async () => {
  const attempts = []
  const failures = []
  const policyDeferred = Promise.withResolvers()
  serviceWorker.controller = {}

  globalThis.Worker = class {
    postMessage({ payload }) {
      attempts.push(payload.retryIfPolicyMissing)
      queueMicrotask(() => {
        const reply = type => this.onmessage?.({ data: { type, killToken: payload.killToken } })
        if (attempts.length === 1) {
          reply('POLICY_RETRY')
          policyDeferred.resolve()
        } else {
          reply('INIT_COMPLETE')
          if (attempts.length > 2) reply('POLICY_MISSING')
        }
      })
    }
  }

  const host = createSandboxHost({
    compiledModule: {},
    sharedMemory: {},
    onWorkerCrash: error => assert.fail(error),
    onScenePolicyMissing: () => failures.push('policy missing'),
  })
  const boot = host.spawn()
  await policyDeferred.promise
  assert.deepEqual(attempts, [true])
  serviceWorker.controller = {}
  serviceWorker.dispatchEvent(new Event('controllerchange'))
  await boot
  assert.deepEqual(attempts, [true, false])
  assert.deepEqual(failures, [])

  delete navigator.serviceWorker
  await host.spawn()
  await host.spawn()
  assert.deepEqual(attempts, [true, false, false, false])
  assert.deepEqual(failures, ['policy missing'])
})

test('spawn and warmup fetch runtime artifacts in parallel and honor sceneJs', { timeout: 3000 }, async () => {
  const prevFetch = globalThis.fetch
  const prevWorker = globalThis.Worker
  try {
    // 1) sceneJs: true skips js_guest.wasm and pkg-rewrite/* in both warmupSandboxRuntime() and spawn()
    const sceneJsUrls = []
    globalThis.fetch = async (input) => {
      const url = String(input)
      sceneJsUrls.push(url)
      if (url.endsWith('.wasm')) {
        return new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
          headers: { 'Content-Type': 'application/wasm' },
        })
      }
      return new Response(null, { status: 404 })
    }
    globalThis.Worker = class {
      postMessage({ payload }) {
        queueMicrotask(() => {
          this.onmessage?.({ data: { type: 'INIT_COMPLETE', killToken: payload.killToken } })
        })
      }
    }

    const modSceneJs = await import('../../deploy/web/engine/sandbox_host.js?sceneJs=1')
    const sceneJsHost = modSceneJs.createSandboxHost({
      compiledModule: {},
      sharedMemory: {},
      sceneJs: true,
      onWorkerCrash: (error) => assert.fail(error),
    })
    modSceneJs.warmupSandboxRuntime({ sceneJs: true })
    await sceneJsHost.spawn()
    assert.ok(sceneJsUrls.some((u) => u.includes('dcl_scene_wasm_bg.wasm')), 'fetches scene runtime')
    assert.ok(!sceneJsUrls.some((u) => u.includes('js_guest.wasm')), 'skips js_guest.wasm when sceneJs=true')
    assert.ok(!sceneJsUrls.some((u) => u.includes('/pkg-rewrite/')), 'skips pkg-rewrite when sceneJs=true')

    // 2) Parallel fetch: all 4 runtime fetches start BEFORE the first one resolves
    const pending = []
    const startedUrls = []
    globalThis.fetch = (input) => {
      const url = String(input)
      startedUrls.push(url)
      const deferred = Promise.withResolvers()
      pending.push({ url, resolve: deferred.resolve })
      return deferred.promise
    }
    const modParallel = await import('../../deploy/web/engine/sandbox_host.js?parallel=1')
    const parallelHost = modParallel.createSandboxHost({
      compiledModule: {},
      sharedMemory: {},
      sceneJs: false,
      onWorkerCrash: (error) => assert.fail(error),
    })
    modParallel.warmupSandboxRuntime({ sceneJs: false })
    // Give microtasks a tick for Promise.all to kick off all fetches
    await Promise.resolve()
    assert.ok(startedUrls.some((u) => u.includes('dcl_scene_wasm_bg.wasm')), 'started scene wasm')
    assert.ok(startedUrls.some((u) => u.includes('js_guest.wasm')), 'started interpreter wasm')
    assert.ok(startedUrls.some((u) => u.includes('scene_rewrite.wasm')), 'started rewrite wasm')
    assert.ok(startedUrls.some((u) => u.includes('tables.txt')), 'started tables.txt')
    assert.ok(startedUrls.some((u) => u.includes('library.js')), 'started library.js')
    assert.ok(startedUrls.some((u) => u.includes('/_scene')), 'started /_scene routes')

    // Now resolve all pending fetches and verify spawn() reuses the warmed promises
    for (const item of pending) {
      if (item.url.endsWith('.wasm')) {
        item.resolve(new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
          headers: { 'Content-Type': 'application/wasm' },
        }))
      } else if (item.url.includes('/pkg-rewrite/')) {
        item.resolve(new Response(''))
      } else {
        item.resolve(new Response(null, { status: 404 }))
      }
    }
    const countBeforeSpawn = startedUrls.length
    await parallelHost.spawn()
    assert.equal(startedUrls.length, countBeforeSpawn, 'spawn reuses warmed runtime fetches')

    // 3) Retry semantics: if warmupSandboxRuntime() fails on one artifact, its cache clears and spawn() retries cleanly
    let interpreterAttempts = 0
    globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes('js_guest.wasm')) {
        interpreterAttempts += 1
        if (interpreterAttempts === 1) throw new Error('transient network error')
      }
      if (url.endsWith('.wasm')) {
        return new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
          headers: { 'Content-Type': 'application/wasm' },
        })
      }
      return url.includes('/pkg-rewrite/') ? new Response('') : new Response(null, { status: 404 })
    }
    const modRetry = await import('../../deploy/web/engine/sandbox_host.js?retry=1')
    const retryHost = modRetry.createSandboxHost({
      compiledModule: {},
      sharedMemory: {},
      sceneJs: false,
      onWorkerCrash: (error) => assert.fail(error),
    })
    modRetry.warmupSandboxRuntime({ sceneJs: false })
    // Let the failed warmup promise settle and clear the failed cache slot
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(interpreterAttempts, 1, 'warmup attempted interpreter once')
    await retryHost.spawn()
    assert.equal(interpreterAttempts, 2, 'spawn retried failed interpreter cleanly')
  } finally {
    globalThis.fetch = prevFetch
    globalThis.Worker = prevWorker
  }
})
