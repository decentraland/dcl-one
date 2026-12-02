import { InMemoryTransport, RPC } from '@dcl/mini-rpc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fs } from '#preload';

import type { RPCInfo } from './';
import { StorageRPC } from './storage';

// `getPath` lives beside the scene server, whose store import would start the app's requests.
vi.mock('./scene/server', () => ({ SceneRpcServer: vi.fn() }));

describe('StorageRPC', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    const parent = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    parent.connect(iframe);
    iframe.connect(parent);
    const info = { project: { path: '/scenes/demo' } } as unknown as RPCInfo;
    new StorageRPC(parent, {}, info);
    inspector = new RPC('IframeStorage', iframe);
    vi.mocked(fs.resolveWithin).mockImplementation(async (base, relative) => `${base}/${relative}`);
  });

  describe('when the inspector asks for a byte range of a file', () => {
    it('should read only that range of the file inside the project', async () => {
      vi.mocked(fs.readFileRange).mockResolvedValue(Buffer.from('glTF'));

      const bytes = await inspector.request('read_file_range', {
        path: 'assets/suit.glb',
        offset: 0,
        length: 4,
      });

      expect(Buffer.from(bytes).toString()).toBe('glTF');
      expect(fs.resolveWithin).toHaveBeenCalledWith('/scenes/demo', 'assets/suit.glb');
      expect(fs.readFileRange).toHaveBeenCalledWith('/scenes/demo/assets/suit.glb', 0, 4);
      expect(fs.readFile).not.toHaveBeenCalled();
    });
  });
});
