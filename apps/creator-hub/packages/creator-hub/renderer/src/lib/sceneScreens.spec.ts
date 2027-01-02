import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchSceneScreens, mergeScreens, screensOf } from './sceneScreens';

vi.mock('/@/config', () => ({
  config: {
    get: (key: string) =>
      ({
        PEER_URL: 'https://peer.example',
        WORLDS_CONTENT_SERVER_URL: 'https://worlds.example',
      })[key] ?? '',
  },
}));

const adminTools = (name: string, players: unknown) => ({
  name,
  data: { '512': { json: { videoControl: { isEnabled: true, videoPlayers: players } } } },
});

const COMPOSITE = {
  version: 1,
  components: [
    { name: 'core::Transform', data: { '512': { json: {} } } },
    adminTools('asset-packs::AdminTools-v1', [
      { entity: 520, customName: 'Main stage' },
      { entity: 521, customName: '  ' },
      { entity: 520, customName: 'Again' },
      { entity: 'x', customName: 'Not an entity' },
    ]),
  ],
};

describe('screensOf', () => {
  it("should list the Admin Tools' video screens once each, in their order", () => {
    expect(screensOf(COMPOSITE)).toEqual([
      { entity: 520, name: 'Main stage' },
      { entity: 521, name: '' },
    ]);
  });

  it('should find none without Admin Tools or without their video control', () => {
    expect(screensOf({ components: [{ name: 'core::Transform', data: {} }] })).toEqual([]);
    expect(screensOf({ components: [adminTools('asset-packs::AdminTools', undefined)] })).toEqual(
      [],
    );
    expect(screensOf(null)).toEqual([]);
  });
});

describe('mergeScreens', () => {
  it('should list every screen of the scene, with what the gatekeeper stores for it', () => {
    const stored = [
      { entity: 521, src: 'https://video.example/b.m3u8', playing: true },
      { entity: 900, src: 'https://video.example/old.mp4' },
    ];
    const slots = [
      { entity: 520, name: 'Main stage' },
      { entity: 521, name: '' },
    ];

    expect(mergeScreens(stored, slots)).toEqual([
      { screen: { entity: 520, src: '' }, name: 'Main stage' },
      { screen: stored[0], name: '' },
      { screen: stored[1], name: '' },
    ]);
  });

  it('should keep the stored screens alone when the scene could not be read', () => {
    const stored = [{ entity: 521, src: 'https://video.example/b.m3u8' }];

    expect(mergeScreens(stored, null)).toEqual([{ screen: stored[0], name: '' }]);
  });
});

describe('fetchSceneScreens', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("should read the composite the scene was deployed with from the world's content server", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === 'https://worlds.example/contents/bafkreiscene') {
        return Response.json({
          content: [
            { file: 'bin/index.js', hash: 'bafkreicode' },
            { file: 'assets/scene/main.composite', hash: 'bafkreicomposite' },
          ],
        });
      }
      if (url === 'https://worlds.example/contents/bafkreicomposite') {
        return Response.json(COMPOSITE);
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetch);

    expect(await fetchSceneScreens({ kind: 'world', entityId: 'bafkreiscene' })).toEqual([
      { entity: 520, name: 'Main stage' },
      { entity: 521, name: '' },
    ]);
  });

  it('should find none in a scene deployed without a composite', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ content: [{ file: 'bin/index.js', hash: 'h' }] })),
    );

    expect(await fetchSceneScreens({ kind: 'land', entityId: 'bafkreiscene' })).toEqual([]);
  });

  it('should fail when the content server does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 503 })),
    );

    await expect(fetchSceneScreens({ kind: 'land', entityId: 'bafkreiscene' })).rejects.toThrow(
      '503',
    );
  });

  it('should cancel the body of a refused answer, so its connection is not held', async () => {
    const response = new Response('down', { status: 503 });
    const cancel = vi.spyOn(response.body!, 'cancel');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );

    await expect(fetchSceneScreens({ kind: 'land', entityId: 'bafkreiscene' })).rejects.toThrow(
      '503',
    );
    expect(cancel).toHaveBeenCalled();
  });
});
