import { describe, expect, it, vi } from 'vitest';

// A one-triangle glTF whose vertex buffer is a separate file, as models exported with external
// textures or buffers are.
const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
const gltf = {
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  accessors: [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', max: [1, 1, 0], min: [0, 0, 0] },
  ],
  bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
  buffers: [{ uri: 'triangle.bin', byteLength: positions.byteLength }],
};

const files = vi.hoisted(() => new Map<string, Uint8Array>());

// Only the data layer is faked: no Babylon renderer runs, so there is no scene context, as in
// the Bevy editor.
vi.mock('../../../redux/data-layer', () => {
  const read = (path: string) => {
    const content = files.get(path);
    if (!content) throw new Error(`no file ${path}`);
    return content;
  };
  return {
    getDataLayerInterface: () => ({
      getFile: async ({ path }: { path: string }) => ({ content: read(path) }),
      getAssetData: async ({ path }: { path: string }) => ({ data: read(path) }),
    }),
  };
});

import { getResourcesFromModels } from './get-resources';

describe('getResourcesFromModels without a renderer scene', () => {
  it('finds the files a model loads from beside it', async () => {
    files.set('assets/models/triangle.gltf', new TextEncoder().encode(JSON.stringify(gltf)));
    files.set('assets/models/triangle.bin', new Uint8Array(positions.buffer));

    const resources = await getResourcesFromModels(['assets/models/triangle.gltf']);

    expect(resources).toEqual(['assets/models/triangle.bin']);
  });
});
