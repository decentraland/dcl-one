import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import composite from '../packs/smart_items/assets/photo_mural/composite.json';
import { fakeSdkEcs, loadScriptEngine } from './script-harness';

const getSceneInformation = vi.hoisted(() => vi.fn());

vi.mock('@dcl/sdk/ecs', () => fakeSdkEcs());
vi.mock('@dcl/sdk/math', () => import('@dcl/ecs-math'));
// One stub file stands for every `~system` module: the mock keeps the others.
vi.mock('~system/Runtime', async original => ({
  ...(await original<object>()),
  getSceneInformation,
}));

type Values = { value: { path?: string; jsonPayload?: string }[] };

const values = (name: string) =>
  (composite.components.find(c => c.name === name)!.data as unknown as { '0': { json: Values } })[
    '0'
  ].json.value;

const PLACES = 'https://places.decentraland.org/api';
const photosOf = (place: string) =>
  `https://camera-reel-service.decentraland.org/api/places/${place}/images`;

describe('Photo Mural', () => {
  it('should call its own script from the Reset action, wherever the item is installed', () => {
    const [reset] = values('asset-packs::Actions');
    const [script] = values('asset-packs::Script');

    expect(JSON.parse(reset.jsonPayload!).scriptPath).toBe(script.path);
    expect(script.path).toBe('{assetPath}/photoMural.ts');
  });

  describe('when it uses the current scene', () => {
    let fetched: string[];

    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fetched = [];
      vi.stubGlobal('fetch', async (url: string) => {
        fetched.push(url);
        return {
          json: async () => {
            if (!url.startsWith(PLACES)) return { images: [] };
            // Places gives a world's name as its id, and a parcel's place a UUID.
            const id = url.includes('world_names=') ? 'mural.dcl.eth' : 'place-1';
            return { ok: true, data: [{ id }] };
          },
        };
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it.each([
      {
        from: 'its world',
        sceneJson: { worldConfiguration: { name: 'mural.dcl.eth' }, scene: { base: '10,20' } },
        place: `${PLACES}/destinations?world_names=mural.dcl.eth&only_worlds=true&limit=1`,
        photos: photosOf('mural.dcl.eth'),
      },
      {
        from: 'its base parcel, with no world',
        sceneJson: { scene: { base: '10,20' } },
        place: `${PLACES}/places/?positions=10,20`,
        photos: photosOf('place-1'),
      },
    ])('should load the photos of $from', async ({ sceneJson, place, photos }) => {
      getSceneInformation.mockResolvedValue({ metadataJson: JSON.stringify(sceneJson) });
      const ecs = await loadScriptEngine();
      const { PhotoMural } = await import('../packs/smart_items/assets/photo_mural/photoMural');

      await new PhotoMural('src', ecs.engine.addEntity()).start();

      expect(fetched).toEqual([place, photos]);
      expect(console.error).not.toHaveBeenCalledWith(
        'PhotoMural: No valid configuration found (world or coordinates)',
      );
    });
  });
});
