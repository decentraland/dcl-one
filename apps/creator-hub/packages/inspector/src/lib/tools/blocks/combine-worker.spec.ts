import { vi } from 'vitest';

import type { CombineRequest } from './combine';

const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('manifold-3d', () => ({ default: load }));
vi.mock('manifold-3d/manifold.wasm', () => ({ default: 'manifold.wasm' }));
vi.mock('./combine', () => ({ combineShapes: () => ({ problem: 'apart' }) }));

describe('when the library that combines blocks fails to load', () => {
  it('should load it again with the next request, and then keep it', async () => {
    const post = vi.spyOn(self, 'postMessage').mockImplementation(() => {});
    load.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ setup() {} });
    await import('./combine-worker');
    const request = {} as CombineRequest;
    for (const id of [1, 2, 3]) {
      await self.onmessage!.call(window, { data: { id, request } } as MessageEvent);
    }
    expect(post.mock.calls.map(([message]) => message)).toEqual([
      { id: 1, error: 'offline' },
      { id: 2, result: { problem: 'apart' } },
      { id: 3, result: { problem: 'apart' } },
    ]);
    expect(load).toHaveBeenCalledTimes(2);
    self.onmessage = null;
    post.mockRestore();
  });
});
