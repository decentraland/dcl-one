import type { ReadRange } from '../../utils/gltf';
import { GLB_HEAD_BYTES, MAX_GLB_READ_BYTES } from '../../utils/gltf';
import { readGltfHulls } from './gltf-hulls';
import type { Hull } from './gltf-hulls';

const gltf = (json: unknown) => new TextEncoder().encode(JSON.stringify(json));

function glb(json: unknown, binary: Uint8Array): Uint8Array {
  const text = gltf(json);
  const jsonBytes = Math.ceil(text.byteLength / 4) * 4;
  const out = new Uint8Array(12 + 8 + jsonBytes + 8 + binary.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.byteLength, true);
  view.setUint32(12, jsonBytes, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonBytes);
  out.set(text, 20);
  view.setUint32(20 + jsonBytes, binary.byteLength, true);
  view.setUint32(24 + jsonBytes, 0x004e4942, true);
  out.set(binary, 28 + jsonBytes);
  return out;
}

function extent(hull: Hull) {
  const range = (axis: 'x' | 'y' | 'z') => {
    const values = hull.map(point => point[axis]);
    return [Math.min(...values), Math.max(...values)].map(v => Math.round(v * 1000) / 1000 + 0);
  };
  return { x: range('x'), y: range('y'), z: range('z') };
}

const FLOAT = 5126;
const box = { componentType: FLOAT, min: [1, 0, 2], max: [2, 1, 4] };
const mesh = (accessor = 0) => ({ primitives: [{ attributes: { POSITION: accessor } }] });

const reader = (file: Uint8Array) =>
  vi.fn<ReadRange>(async (offset, length) => file.slice(offset, offset + length));
const readHulls = (file: Uint8Array) => readGltfHulls(reader(file));

describe('readGltfHulls', () => {
  it('should return the extent of a mesh, with X mirrored into the entity space', async () => {
    const hulls = await readHulls(
      gltf({ scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [mesh()], accessors: [box] }),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-2, -1], y: [0, 1], z: [2, 4] }]);
  });

  it('should apply the transforms of the node and its parents', async () => {
    const hulls = await readHulls(
      gltf({
        scenes: [{ nodes: [0] }],
        nodes: [
          { translation: [10, 0, 0], children: [1] },
          // A quarter turn about Y: +X goes to -Z and +Z to +X.
          { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [2, 2, 2], mesh: 0 },
        ],
        meshes: [mesh()],
        accessors: [box],
      }),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-18, -14], y: [0, 2], z: [-4, -2] }]);
  });

  it('should leave out colliders, unless the model has nothing else', async () => {
    const accessors = [box, { componentType: FLOAT, min: [0, 0, 0], max: [9, 9, 9] }];
    const meshes = [mesh(0), mesh(1)];
    const wall = { name: 'wall_collider', mesh: 1 };
    const both = gltf({
      scenes: [{ nodes: [0, 1] }],
      nodes: [{ mesh: 0 }, wall],
      meshes,
      accessors,
    });
    const only = gltf({ scenes: [{ nodes: [0] }], nodes: [wall], meshes, accessors });
    expect((await readHulls(both)).map(hull => extent(hull).y)).toEqual([[0, 1]]);
    expect((await readHulls(only)).map(hull => extent(hull).y)).toEqual([[0, 9]]);
  });

  it('should scale normalized integer extents', async () => {
    const accessors = [
      { componentType: 5122, normalized: true, min: [-32767, 0, 0], max: [32767, 32767, 32767] },
    ];
    const hulls = await readHulls(
      gltf({ scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [mesh()], accessors }),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-1, 1], y: [0, 1], z: [0, 1] }]);
  });

  describe('when the mesh is skinned', () => {
    const skinned = (buffer: object = {}) => ({
      scenes: [{ nodes: [0, 1] }],
      nodes: [{ mesh: 0, skin: 0, translation: [50, 50, 50] }, { translation: [0, 3, 0] }],
      meshes: [mesh()],
      skins: [{ joints: [1], inverseBindMatrices: 1 }],
      accessors: [
        { componentType: FLOAT, min: [0, 0, 0], max: [100, 100, 100] },
        { componentType: FLOAT, bufferView: 0, byteOffset: 16 },
      ],
      bufferViews: [{ buffer: 0, byteOffset: 32 }],
      buffers: [buffer],
    });
    // Scales by 0.01, after the 48 bytes that the accessor and its view skip.
    const inverseBind = [0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1];
    const binary = new Uint8Array(1024 * 1024);
    binary.set(new Uint8Array(new Float32Array(inverseBind).buffer), 48);

    it('should place it by its joint, reading one matrix of the binary chunk', async () => {
      const file = glb(skinned(), binary);
      const read = reader(file);
      const hulls = await readGltfHulls(read);
      expect(hulls.map(extent)).toEqual([{ x: [-1, 0], y: [3, 4], z: [0, 1] }]);
      const binaryStart = file.byteLength - binary.byteLength;
      expect(read.mock.calls).toEqual([
        [0, GLB_HEAD_BYTES],
        [binaryStart + 48, 64],
      ]);
    });

    it('should place it by its own node when the matrix can not be read', async () => {
      const ownNode = [{ x: [-150, -50], y: [50, 150], z: [50, 150] }];
      const external = gltf(skinned({ uri: 'model.bin' }));
      const truncated = glb(skinned(), new Uint8Array(8));
      expect((await readHulls(external)).map(extent)).toEqual(ownNode);
      expect((await readHulls(truncated)).map(extent)).toEqual(ownNode);
    });
  });

  describe('when the JSON is longer than the first read', () => {
    const long = (length: number) => ({
      nodes: [{ mesh: 0 }],
      meshes: [mesh()],
      accessors: [box],
      extras: 'x'.repeat(length),
    });

    it.each([
      ['GLB', (json: object) => glb(json, new Uint8Array(4))],
      ['text glTF', gltf],
    ])('should read the rest of a %s, up to the limit', async (_, encode) => {
      expect(await readHulls(encode(long(GLB_HEAD_BYTES)))).toHaveLength(1);
      expect(await readHulls(encode(long(MAX_GLB_READ_BYTES)))).toEqual([]);
    });
  });

  it.each([
    ['not glTF', new Uint8Array([1, 2, 3])],
    ['without meshes', gltf({ nodes: [{ name: 'empty' }] })],
    ['with a null node', gltf({ nodes: [null] })],
    ['with nodes that are not a list', gltf({ nodes: 3 })],
    ['with a node inside itself', gltf({ scenes: [{ nodes: [0] }], nodes: [{ children: [0] }] })],
    [
      'with a short matrix',
      gltf({ nodes: [{ mesh: 0, matrix: [1] }], meshes: [mesh()], accessors: [box] }),
    ],
  ])('should return nothing for a file %s', async (_, file) => {
    expect(await readHulls(file)).toEqual([]);
  });

  it('should use the node of a mesh whose skin is malformed', async () => {
    const json = { nodes: [{ mesh: 0, skin: 0 }], meshes: [mesh()], accessors: [box] };
    expect(await readHulls(gltf({ ...json, skins: [{}] }))).toHaveLength(1);
    expect(await readHulls(gltf({ ...json, skins: [null] }))).toHaveLength(1);
  });

  it('should reject when the file can not be read', async () => {
    await expect(readGltfHulls(() => Promise.reject(new Error('offline')))).rejects.toThrow();
  });
});
