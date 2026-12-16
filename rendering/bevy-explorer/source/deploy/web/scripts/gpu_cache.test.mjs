import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { initGpuCache } from '../engine/gpu_cache.js';

// Capture snapshots at the IndexedDB boundary, including the structured clone of the index.
const writes = [];
const changes = [];
let clears = 0;
globalThis.__setShaderCompiling = busy => changes.push(busy);
let onPut;
function request(result) {
  const req = { result };
  queueMicrotask(() => req.onsuccess({ target: req }));
  return req;
}

const db = {
  transaction() {
    const tx = {
      objectStore(name) {
        return {
          get: key => request(key === 'gpuCacheKey' ? 'test' : undefined),
          clear() { clears++; return request(); },
          put(value, key) {
            writes.push({ name, key, value: structuredClone(value) });
            onPut?.(name, tx);
          },
        };
      },
    };
    setImmediate().then(() => {
      if (!tx.held) tx.oncomplete?.();
    });
    return tx;
  },
};

globalThis.indexedDB = { open: () => request(db) };
let loseDevice;
globalThis.GPUAdapter = class {
  async requestDevice() {
    return {
      lost: new Promise(resolve => { loseDevice = resolve; }),
      createShaderModule: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createRenderPipelineAsync: async () => ({}),
    };
  }
};

before(() => initGpuCache('test', false));

test('a burst persists one complete GPU index and the original descriptors', async t => {
  const device = await new GPUAdapter().requestDevice({});
  await setImmediate();
  const initialShaders = writes.filter(w => w.name === 'shader').map(w => w.key);
  writes.length = 0;
  const descriptor = { code: 'first' };
  const shader = device.createShaderModule(descriptor);
  descriptor.code = 'second';
  device.createShaderModule(descriptor);
  assert.equal(device.createShaderModule({ code: 'first' }), shader);
  const pipeline = device.createRenderPipeline({ label: 'sync' });
  await setImmediate();

  const indexes = writes.filter(w => w.name === 'requiredItems');
  assert.equal(indexes.length, 1);
  const index = indexes[0].value;
  assert(index.get('pipeline').has(pipeline.__gpu_hash));
  const shaders = writes.filter(w => w.name === 'shader');
  assert.deepEqual(shaders.map(w => JSON.parse(w.value)[0].code), ['first', 'second']);
  assert.deepEqual(index.get('shader'), new Set([...initialShaders, ...shaders.map(w => w.key)]));

  // Start another burst as soon as IndexedDB clones the first index.
  let second;
  onPut = name => {
    if (name !== 'requiredItems') return;
    onPut = undefined;
    second = device.createShaderModule({ code: 'fourth' });
  };
  const first = device.createShaderModule({ code: 'third' });
  await setImmediate();
  const snapshots = writes.filter(w => w.name === 'requiredItems').map(w => w.value.get('shader'));
  assert.equal(snapshots.length, 3);
  assert.deepEqual(snapshots[1], new Set([...snapshots[0], first.__gpu_hash]));
  assert.deepEqual(snapshots[2], new Set([...snapshots[1], second.__gpu_hash]));

  // Hold both cache writes open until the GPU has signalled readiness.
  const held = new Map();
  onPut = (name, tx) => {
    tx.held = true;
    held.set(name, tx);
  };
  globalThis.allowADummyPipeline();
  const asyncDescriptor = { label: 'async' };
  device.createRenderPipeline(asyncDescriptor);
  asyncDescriptor.label = 'changed';
  let ready = false;
  globalThis.waitForPipelines().then(() => { ready = true; });
  await setImmediate();
  assert.equal(ready, true);
  assert.deepEqual(new Set(held.keys()), new Set(['pipeline', 'requiredItems']));
  const pipelines = writes.filter(w => w.name === 'pipeline');
  assert.deepEqual(pipelines.map(w => JSON.parse(w.value)[0].label), ['sync', 'async']);
  const latest = writes.filter(w => w.name === 'requiredItems').at(-1).value;
  assert.deepEqual(latest.get('pipeline'), new Set(pipelines.map(w => w.key)));

  // An abort can arrive without a preceding error event.
  const warn = t.mock.method(console, 'warn', () => {});
  for (const tx of held.values()) {
    tx.error = new DOMException('Quota exceeded', 'QuotaExceededError');
    tx.onabort({ target: tx });
  }
  onPut = undefined;
  await setImmediate();
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]).sort(), [
    '[GPU Cache] failed to store pipeline',
    '[GPU Cache] failed to store requiredItems',
  ]);
});

test('each pipeline can render when its own compilation finishes', async t => {
  const device = await new GPUAdapter().requestDevice({});
  const pending = new Map();
  t.mock.method(device, 'createRenderPipelineAsync', ({ label }) => {
    return new Promise((resolve, reject) => pending.set(label, { resolve, reject }));
  });
  const start = label => {
    globalThis.allowADummyPipeline();
    device.createRenderPipeline({ label });
    return globalThis.waitForPipelines();
  };

  await delay(0);
  changes.length = 0;
  globalThis.setDeferredPipelines(4);
  globalThis.setDeferredPipelines(2);
  assert.deepEqual(changes, [true]);
  globalThis.setDeferredPipelines(0);
  await delay(0);
  assert.deepEqual(changes, [true, false]);
  changes.length = 0;
  let slowReady = false;
  const slow = start('slow').then(() => { slowReady = true; });
  const fast = start('fast');
  const failed = start('failed');
  const fourth = start('fourth');
  assert.equal(globalThis.pipelineBacklog(), 4);
  const pipeline = {};
  pending.get('fast').resolve(pipeline);
  await fast;
  assert.equal(globalThis.pipelineBacklog(), 3);
  assert.equal(slowReady, false);
  assert.equal(device.createRenderPipeline({ label: 'fast' }), pipeline);

  globalThis.setDeferredPipelines(1);
  await setImmediate();
  const persisted = () => writes.filter(w => w.name === 'pipeline').length;
  const beforeFailure = persisted();
  pending.get('failed').reject(new Error('compile failed'));
  await assert.rejects(failed, /compile failed/);
  await setImmediate();
  assert.equal(persisted(), beforeFailure);
  assert.equal(globalThis.pendingAsyncPipelineCount, 2);
  pending.get('slow').resolve({});
  pending.get('fourth').resolve({});
  await Promise.all([slow, fourth]);
  assert.equal(globalThis.pendingAsyncPipelineCount, 0);

  assert.deepEqual(changes, [true]);
  globalThis.setDeferredPipelines(0);
  await Promise.resolve();

  // A rejected descriptor must not turn into a cache hit.
  const retry = start('failed');
  assert.equal(globalThis.lastPipelineWasValid(), false);
  assert.equal(globalThis.pipelineBacklog(), 1);
  await delay(0);
  assert.deepEqual(changes, [true, false]);
  pending.get('failed').resolve(pipeline);
  await retry;
  await delay(0);
  assert.deepEqual(changes, [true, false]);
  assert.equal(device.createRenderPipeline({ label: 'failed' }), pipeline);
});

test('same-descriptor replacement keeps the cache and restores deferred starts', async () => {
  const first = await new GPUAdapter().requestDevice({});
  const before = clears;
  changes.length = 0;
  globalThis.setDeferredPipelines(1);
  loseDevice({ reason: 'destroyed' });
  await Promise.resolve();
  await delay(0);
  assert.deepEqual(changes, [true, false]);
  const replacement = await new GPUAdapter().requestDevice({});
  assert.notEqual(replacement, first);
  assert.equal(clears, before);
  assert.deepEqual(changes, [true, false, true]);
  globalThis.setDeferredPipelines(0);
});

test('a lost device cannot populate the replacement cache or change its pending count', async t => {
  const old = await new GPUAdapter().requestDevice({});
  let finish;
  t.mock.method(old, 'createRenderPipelineAsync', () => new Promise(resolve => { finish = resolve; }));
  function start(label) {
    globalThis.allowADummyPipeline();
    old.createRenderPipeline({ label });
    return globalThis.waitForPipelines();
  }
  changes.length = 0;
  t.after(() => globalThis.setDeferredPipelines(0));
  const pending = start('before loss');
  assert.equal(globalThis.pendingAsyncPipelineCount, 1);
  loseDevice({ reason: 'destroyed' });
  await Promise.resolve();
  assert.equal(globalThis.pendingAsyncPipelineCount, 0);
  globalThis.setDeferredPipelines(1);
  assert.deepEqual(changes, []);
  const replacement = await new GPUAdapter().requestDevice({});
  assert.deepEqual(changes, [true]);
  const stale = {};
  finish(stale);
  await pending;
  assert.notEqual(replacement.createRenderPipeline({ label: 'before loss' }), stale);
  const late = start('after loss');
  assert.equal(globalThis.pendingAsyncPipelineCount, 0);
  finish({});
  await late;
  assert.equal(globalThis.pendingAsyncPipelineCount, 0);
});
