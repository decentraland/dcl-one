import { describe, expect, it } from 'vitest';

import type { SdkContextValue } from '../../lib/sdk/context';
import type { IDataLayer } from '../../redux/data-layer';
import { DEFAULT_SETTINGS, encodeSettings } from '../../lib/tools/terrain/codec';
import type { ScatterModel } from '../../lib/tools/terrain/codec';
import { collectUsedAssets, findAssetsNamedInCode, scanForUnusedAssets } from './utils';

// The engine is reduced to what the scan reads: the component definitions and, for each one, the
// entities that carry it.
function sdkWith(byComponent: Map<object, unknown[]>, components: Record<string, object>) {
  return {
    components,
    engine: {
      *getEntitiesWith(component: object) {
        for (let i = 0; i < (byComponent.get(component)?.length ?? 0); i++) yield [512 + i];
      },
    },
  } as unknown as SdkContextValue;
}

function withValues(values: unknown[]) {
  const component = { getOrNull: (entity: number) => values[entity - 512] ?? null };
  return { component, values };
}

describe('collectUsedAssets', () => {
  describe('when a Script param holds a file picked from the scene', () => {
    const scriptLayout = (value: unknown) =>
      JSON.stringify({ params: { skyboxTexture: { type: 'string', format: 'image', value } } });

    function collect(layout: string) {
      const script = withValues([
        { value: [{ path: 'assets/skybox/skybox-controller.ts', priority: 0, layout }] },
      ]);
      const components = { Script: script.component, Actions: {} };
      return collectUsedAssets(sdkWith(new Map([[script.component, script.values]]), components));
    }

    it('should count the file as used', () => {
      expect(collect(scriptLayout('assets/scene/Images/Sky.png'))).toContain(
        'assets/scene/images/sky.png',
      );
    });

    it('should skip an empty file param', () => {
      expect([...collect(scriptLayout(''))]).not.toContain('');
    });

    it('should skip a layout that does not parse', () => {
      expect(() => collect('{not json')).not.toThrow();
    });
  });
});

describe('findAssetsNamedInCode', () => {
  const paths = [
    'assets/scene/ui/Overlay.png',
    'assets/scene/ui/button.png',
    'assets/scene/ui/red-button.png',
    'assets/scene/models/monster3.glb',
  ];

  it('should find a file named by its full path, whatever the case', () => {
    const code = "uiBackground: { texture: { src: 'assets/scene/ui/overlay.png' } }";
    expect(findAssetsNamedInCode([code], paths)).toEqual(['assets/scene/ui/Overlay.png']);
  });

  it('should find a file whose folder and name are joined in the code', () => {
    const code = "const UI = 'assets/scene/ui/'\nconst src = UI + 'button.png'";
    expect(findAssetsNamedInCode([code], paths)).toEqual(['assets/scene/ui/button.png']);
  });

  it('should not match a name inside a longer file name', () => {
    const code = "const src = 'assets/scene/ui/red-button.png'";
    expect(findAssetsNamedInCode([code], paths)).toEqual(['assets/scene/ui/red-button.png']);
  });

  it('should not find a name built while the code runs', () => {
    const code = "const src = 'assets/scene/models/monster' + level + '.glb'";
    expect(findAssetsNamedInCode([code], paths)).toEqual([]);
  });

  it('should find names in a large source without walking it once per file', () => {
    const many = Array.from({ length: 2000 }, (_, i) => `assets/scene/ui/icon-${i}.png`);
    const code = `${'const filler = 1;'.repeat(50000)}\nconst src = 'icon-1999.png'`;
    expect(findAssetsNamedInCode([code], many)).toEqual(['assets/scene/ui/icon-1999.png']);
  });

  it('should find a file with no extension', () => {
    expect(findAssetsNamedInCode(["read('assets/LICENSE')"], ['assets/LICENSE'])).toEqual([
      'assets/LICENSE',
    ]);
  });

  it('should find nothing when there is no code', () => {
    expect(findAssetsNamedInCode([], paths)).toEqual([]);
  });
});

describe('scanForUnusedAssets', () => {
  const files = [
    { path: 'assets/scene/ui/overlay.png', size: 10 },
    { path: 'assets/scene/ui/spare.png', size: 20 },
  ];
  const emptySdk = sdkWith(new Map(), {});
  const code = new TextEncoder().encode("const src = 'assets/scene/ui/overlay.png'");

  function dataLayerWith(overrides: Record<string, unknown>) {
    return {
      getFilesSizes: async ({ path }: { path: string }) => ({
        files: path === 'src' ? [{ path: 'src/ui.tsx', size: code.length }] : files,
      }),
      getFilesList: async ({ paths }: { paths: string[] }) => ({
        files: paths.map(path => ({ path, content: code, success: true })),
      }),
      ...overrides,
    } as unknown as IDataLayer;
  }

  const unused = (assets: { path: string; unused: boolean }[]) =>
    assets.filter(asset => asset.unused).map(asset => asset.path);

  describe('when the code is read', () => {
    it('should keep the file the code names and report the code as scanned', async () => {
      const result = await scanForUnusedAssets(emptySdk, files, dataLayerWith({}));
      expect(result.codeScanned).toBe(true);
      expect(unused(result.assets)).toEqual(['assets/scene/ui/spare.png']);
      expect(result.assets.find(asset => !asset.unused)?.usedByCode).toBe(true);
    });
  });

  describe('when a code file cannot be read', () => {
    it('should not report the code as scanned', async () => {
      const getFilesList = async ({ paths }: { paths: string[] }) => ({
        files: paths.map(path => ({ path, content: new Uint8Array(0), success: false })),
      });
      const result = await scanForUnusedAssets(emptySdk, files, dataLayerWith({ getFilesList }));
      expect(result.codeScanned).toBe(false);
    });
  });

  describe('when listing the code fails', () => {
    it('should still list the assets and not report the code as scanned', async () => {
      const getFilesSizes = async () => {
        throw new Error('listing failed');
      };
      const result = await scanForUnusedAssets(emptySdk, files, dataLayerWith({ getFilesSizes }));
      expect(result.codeScanned).toBe(false);
      expect(result.assets).toHaveLength(2);
    });
  });

  describe('when the scene has no code', () => {
    it('should not report the code as scanned', async () => {
      const getFilesSizes = async () => ({ files });
      const result = await scanForUnusedAssets(emptySdk, files, dataLayerWith({ getFilesSizes }));
      expect(result.codeScanned).toBe(false);
    });
  });

  describe('when the scene has blueprints', () => {
    const blueprint = 'assets/blueprints/door/blueprint.json';
    const door = 'assets/scene/door.png';
    const all = [blueprint, door, 'assets/scene/spare.png'].map(path => ({ path, size: 1 }));
    const scan = (success: boolean) => {
      const content = new TextEncoder().encode(JSON.stringify({ src: door }));
      const getFilesSizes = async () => ({ files: [] });
      const getFilesList = async ({ paths }: { paths: string[] }) => ({
        files: paths.map(path => ({ path, content, success })),
      });
      return scanForUnusedAssets(emptySdk, all, dataLayerWith({ getFilesSizes, getFilesList }));
    };

    it('should keep them and the files they name, with no copy in the scene', async () => {
      const { assets } = await scan(true);
      expect(unused(assets)).toEqual(['assets/scene/spare.png']);
    });

    it('should fail when one cannot be read, so its files are not offered for deletion', async () => {
      await expect(scan(false)).rejects.toThrow(blueprint);
    });
  });

  describe('when the scene has a terrain folder', () => {
    const chunk = 'assets/terrain/chunks/0_0.0123abcd.glb';
    const settingsPath = 'assets/terrain/terrain.json';
    const parcelFiles = [
      'assets/terrain/src/0_0.bin',
      'assets/terrain/src/-1_12.bin',
      'assets/terrain/src/0_0.scatter.bin',
    ];
    const stamp = 'assets/terrain/src/stamps/crater.png';
    const texture = 'assets/terrain/chunks/textures/moss-1a2b3c4d.png';
    const tree = 'assets/asset-packs/tree/Tree_01/Tree_01.glb';
    const leftovers = [
      'assets/terrain/src/heightmap.png',
      'assets/terrain/src/stamps/removed.png',
      'assets/terrain/chunks/0_0.deadbeef.glb',
      'assets/scene/spare.png',
    ];
    const needed = [settingsPath, ...parcelFiles, stamp, texture, tree];
    const terrainFiles = [chunk, ...needed, ...leftovers].map(path => ({ path, size: 1 }));
    const settings = encodeSettings({
      ...DEFAULT_SETTINGS,
      layers: [{ id: 'moss', name: 'Moss', texture, edge: 0 }],
      scatter: [{ id: 'tree', name: 'Tree', src: tree } as ScatterModel],
      stamps: [{ id: 'crater', name: 'Crater', src: stamp }],
    });

    function scan(src: string, readable = true, content = settings) {
      const gltf = withValues([{ src }]);
      const sdk = sdkWith(new Map([[gltf.component, gltf.values]]), {
        GltfContainer: gltf.component,
      });
      const dataLayer = {
        getFilesSizes: async () => ({ files: [] }),
        getFilesList: async ({ paths }: { paths: string[] }) => ({
          files: paths.map(path => ({
            path,
            content: path === settingsPath && readable ? content : new Uint8Array(0),
            success: path === settingsPath && readable,
          })),
        }),
      } as unknown as IDataLayer;
      return scanForUnusedAssets(sdk, terrainFiles, dataLayer);
    }

    it('should keep the files the terrain tool needs to edit the terrain', async () => {
      const { assets } = await scan(chunk);
      expect(unused(assets).filter(path => needed.includes(path))).toEqual([]);
    });

    it('should still list the terrain files nothing needs', async () => {
      const { assets } = await scan(chunk);
      expect(unused(assets).sort()).toEqual([...leftovers].sort());
    });

    it('should keep every terrain file when the settings cannot be read', async () => {
      const { assets } = await scan(chunk, false);
      expect(unused(assets).filter(path => path.startsWith('assets/terrain/'))).toEqual([]);
    });

    it('should keep every terrain file when the settings are not valid JSON', async () => {
      const broken = new TextEncoder().encode('<<<<<<< HEAD\n{');
      const { assets } = await scan(chunk, true, broken);
      expect(unused(assets).filter(path => path.startsWith('assets/terrain/'))).toEqual([]);
    });

    it('should keep the files the settings name when one layer is damaged', async () => {
      const damaged = JSON.parse(new TextDecoder().decode(settings));
      damaged.layers.push({ id: 'no texture' });
      const { assets } = await scan(chunk, true, new TextEncoder().encode(JSON.stringify(damaged)));
      expect(unused(assets).sort()).toEqual([...leftovers].sort());
    });

    it('should list the terrain files when no entity shows the terrain', async () => {
      const { assets } = await scan('assets/scene/house.glb');
      expect(unused(assets)).toEqual(expect.arrayContaining([chunk, ...needed]));
    });
  });

  describe('when paths have capital letters and the disk tells case apart', () => {
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    const model = 'assets/Tree_01/Tree_01.gltf';
    const texture = 'assets/Tree_01/Bark.png';
    const composite = 'assets/Custom/Lamp/composite.json';
    const disk = new Map([
      [
        model,
        encode({
          asset: { version: '2.0' },
          images: [{ uri: 'Bark.png' }],
          textures: [{ source: 0 }],
          materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        }),
      ],
      [composite, encode({ components: [{ data: { '0': { json: { src: model } } } }] })],
      [texture, new Uint8Array(0)],
    ]);

    it('should keep the texture of a used model and the composite that names it', async () => {
      const gltf = withValues([{ src: model }]);
      const sdk = sdkWith(new Map([[gltf.component, gltf.values]]), {
        GltfContainer: gltf.component,
      });
      const dataLayer = {
        getFilesSizes: async () => ({ files: [] }),
        getFilesList: async ({ paths }: { paths: string[] }) => ({
          files: paths.map(path => ({
            path,
            content: disk.get(path) ?? new Uint8Array(0),
            success: disk.has(path),
          })),
        }),
      } as unknown as IDataLayer;
      const files = [...disk.keys()].map(path => ({ path, size: 1 }));

      const { assets } = await scanForUnusedAssets(sdk, files, dataLayer);
      expect(unused(assets)).toEqual([]);
    });
  });
});
