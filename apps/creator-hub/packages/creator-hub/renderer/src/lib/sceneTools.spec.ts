import { beforeEach, describe, expect, it, vi } from 'vitest';

import { signedFetch } from './signedFetch';
import {
  CREATOR_TOOL_SIGNER,
  EXPIRED_STREAM_KEY,
  SceneToolError,
  allPages,
  creatorToolMetadata,
  gatekeeper,
  ownAdminGrants,
  presenters,
  sceneBans,
  storageMetadata,
  streamAccess,
} from './sceneTools';

vi.mock('/@/config', () => ({
  config: {
    get: (key: string) =>
      ({
        COMMS_GATEKEEPER_URL: 'https://comms.example',
        PEER_URL: 'https://peer.example',
      })[key] ?? '',
  },
}));
vi.mock('./auth', () => ({ AuthServerProvider: { getAccount: () => '0xabc' } }));
vi.mock('@dcl/single-sign-on-client', () => ({
  localStorageGetIdentity: () => ({ authChain: [] }),
}));
vi.mock('./signedFetch', () => ({ signedFetch: vi.fn() }));

const WORLD_SCENE = { world: 'plaza.dcl.eth', base: { x: 0, y: 0 }, entityId: 'bafkreiold' };

const answer = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status });

describe('creatorToolMetadata', () => {
  it('should sign as the creator tool with the scene its deployment and base parcel name', async () => {
    expect(await creatorToolMetadata(WORLD_SCENE)).toEqual({
      signer: CREATOR_TOOL_SIGNER,
      realmName: 'plaza.dcl.eth',
      realm: { serverName: 'plaza.dcl.eth' },
      sceneId: 'bafkreiold',
      parcel: '0,0',
    });
  });

  describe('when the scene is in Genesis City', () => {
    it("should take the realm name from the catalyst's /about", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(answer(200, { configurations: { realmName: 'hela' } }));

      const metadata = await creatorToolMetadata({ ...WORLD_SCENE, world: null });

      expect(metadata.realmName).toBe('hela');
      expect(String(fetchSpy.mock.calls[0][0])).toBe('https://peer.example/about');
      fetchSpy.mockRestore();
    });
  });
});

describe('storageMetadata', () => {
  it('should name the world as realm for a world scene, and only the parcel otherwise', () => {
    expect(storageMetadata(WORLD_SCENE)).toEqual({
      realm: { serverName: 'plaza.dcl.eth' },
      realmName: 'plaza.dcl.eth',
      parcel: '0,0',
    });
    expect(storageMetadata({ world: null, base: { x: 1, y: 2 } })).toEqual({ parcel: '1,2' });
  });
});

describe('gatekeeper', () => {
  beforeEach(() => {
    vi.mocked(signedFetch).mockReset();
  });

  describe('when the scene was published again since the list was read', () => {
    it('should retry once with the deployment read again', async () => {
      vi.mocked(signedFetch)
        .mockResolvedValueOnce(answer(400, { error: 'Invalid signed scene context' }))
        .mockResolvedValueOnce(answer(200, [{ admin: '0x1' }]));
      const refresh = vi.fn(async () => ({ ...WORLD_SCENE, entityId: 'bafkreinew' }));

      const admins = await gatekeeper(WORLD_SCENE, 'GET', '/scene-admin', undefined, refresh);

      expect(admins).toEqual([{ admin: '0x1' }]);
      expect(vi.mocked(signedFetch).mock.calls.map(([, init]) => init.metadata?.sceneId)).toEqual([
        'bafkreiold',
        'bafkreinew',
      ]);
    });

    it('should not retry when the deployment is the same', async () => {
      vi.mocked(signedFetch).mockResolvedValue(
        answer(400, { error: 'Signed scene is not currently deployed at this place' }),
      );

      await expect(
        gatekeeper(WORLD_SCENE, 'GET', '/scene-admin', undefined, async () => WORLD_SCENE),
      ).rejects.toThrow('Signed scene is not currently deployed at this place');
      expect(signedFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the server refuses the request itself', () => {
    it('should not read the place list again', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(400, { error: 'Invalid address' }));
      const refresh = vi.fn(async () => WORLD_SCENE);

      await expect(
        gatekeeper(WORLD_SCENE, 'POST', '/scene-admin', { admin: 'x' }, refresh),
      ).rejects.toThrow('Invalid address');
      expect(refresh).not.toHaveBeenCalled();
    });
  });

  describe('when the wallet may not manage the scene', () => {
    it("should say it was refused, with the server's reason", async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(403, { error: 'Not an admin' }));

      const error = await gatekeeper(WORLD_SCENE, 'GET', '/scene-admin').catch(e => e);

      expect(error).toBeInstanceOf(SceneToolError);
      expect(error.refused).toBe(true);
      expect(error.message).toBe('Not an admin');
    });
  });
});

describe('ownAdminGrants', () => {
  beforeEach(() => {
    vi.mocked(signedFetch).mockReset();
  });

  it("should sign as the creator tool alone and answer the wallet's grants", async () => {
    const grant = { place_id: '20,30', added_by: '0xdef', created_at: 1 };
    vi.mocked(signedFetch).mockResolvedValue(answer(200, { places: [grant] }));

    await expect(ownAdminGrants()).resolves.toEqual([grant]);
    const [url, init] = vi.mocked(signedFetch).mock.calls[0];
    expect(url).toBe('https://comms.example/scene-admin/places');
    expect(init.method).toBe('GET');
    expect(init.metadata).toEqual({ signer: 'dcl:creator-tool' });
  });

  describe('when the gatekeeper refuses the request', () => {
    it("should fail with the server's reason", async () => {
      vi.mocked(signedFetch).mockResolvedValue(
        answer(401, { message: 'A guest identity cannot sign as a creator tool' }),
      );

      await expect(ownAdminGrants()).rejects.toMatchObject({
        status: 401,
        message: 'A guest identity cannot sign as a creator tool',
      });
    });
  });
});

describe('presenters', () => {
  beforeEach(() => {
    vi.mocked(signedFetch).mockReset();
  });

  describe('when the scene has no stream key', () => {
    it('should answer null rather than fail, since presenters need a key first', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(404, { error: 'No active stream found' }));

      expect(await presenters.list(WORLD_SCENE)).toBeNull();
    });
  });

  describe('when the scene has a stream key', () => {
    it('should list its presenters', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(200, { presenters: ['0xa'] }));

      expect(await presenters.list(WORLD_SCENE)).toEqual(['0xa']);
    });
  });
});

describe('streamAccess', () => {
  beforeEach(() => {
    vi.mocked(signedFetch).mockReset();
  });

  describe('when the scene has no stream key', () => {
    it('should answer null', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(404, { error: 'No active stream found' }));

      expect(await streamAccess.get(WORLD_SCENE)).toBeNull();
    });
  });

  describe('when the stream key has expired', () => {
    it("should say so, from the gatekeeper's answer", async () => {
      vi.mocked(signedFetch).mockResolvedValue(
        answer(404, { error: 'Streaming access has expired' }),
      );

      expect(await streamAccess.get(WORLD_SCENE)).toBe(EXPIRED_STREAM_KEY);
    });

    it('should say so when the key it answers is past its expiry', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(200, { ends_at: Date.now() - 1000 }));

      expect(await streamAccess.get(WORLD_SCENE)).toBe(EXPIRED_STREAM_KEY);
    });

    it('should renew it with the request that creates a key', async () => {
      vi.mocked(signedFetch).mockResolvedValue(answer(200, { ends_at: Date.now() + 1000 }));

      await streamAccess.renew(WORLD_SCENE);

      expect(vi.mocked(signedFetch).mock.calls[0][1].method).toBe('POST');
    });
  });
});

describe('allPages', () => {
  it('should read page after page until a short page', async () => {
    const page = vi.fn(async (offset: number) => ({
      rows: Array.from({ length: offset < 200 ? 100 : 30 }, (_, i) => offset + i),
    }));

    const rows = await allPages(page);

    expect(rows).toHaveLength(230);
    expect(page.mock.calls.map(([offset]) => offset)).toEqual([0, 100, 200]);
  });

  it('should stop once it holds the total the server reports', async () => {
    const page = vi.fn(async () => ({
      rows: Array.from({ length: 100 }, (_, i) => i),
      total: 100,
    }));

    expect(await allPages(page)).toHaveLength(100);
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe('sceneBans', () => {
  beforeEach(() => {
    vi.mocked(signedFetch).mockReset();
  });

  it('should list every ban, past the first hundred', async () => {
    const bans = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ bannedAddress: `0x${from + i}`, name: '' }));
    vi.mocked(signedFetch)
      .mockResolvedValueOnce(answer(200, { results: bans(0, 100), total: 120 }))
      .mockResolvedValueOnce(answer(200, { results: bans(100, 20), total: 120 }));

    const list = await sceneBans.list(WORLD_SCENE);

    expect(list).toHaveLength(120);
    expect(vi.mocked(signedFetch).mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining('/scene-bans?limit=100&offset=0'),
      expect.stringContaining('/scene-bans?limit=100&offset=100'),
    ]);
  });
});
