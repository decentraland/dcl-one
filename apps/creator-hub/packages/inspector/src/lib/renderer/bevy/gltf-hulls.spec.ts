import { parseGltfHulls } from './gltf-hulls';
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

describe('parseGltfHulls', () => {
  it('should return the extent of a mesh, with X mirrored into the entity space', () => {
    const hulls = parseGltfHulls(
      gltf({ scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [mesh()], accessors: [box] }),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-2, -1], y: [0, 1], z: [2, 4] }]);
  });

  it('should apply the transforms of the node and its parents', () => {
    const hulls = parseGltfHulls(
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

  it('should leave out colliders, unless the model has nothing else', () => {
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
    expect(parseGltfHulls(both).map(hull => extent(hull).y)).toEqual([[0, 1]]);
    expect(parseGltfHulls(only).map(hull => extent(hull).y)).toEqual([[0, 9]]);
  });

  it('should scale normalized integer extents', () => {
    const accessors = [
      { componentType: 5122, normalized: true, min: [-32767, 0, 0], max: [32767, 32767, 32767] },
    ];
    const hulls = parseGltfHulls(
      gltf({ scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [mesh()], accessors }),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-1, 1], y: [0, 1], z: [0, 1] }]);
  });

  it('should place a skinned mesh by its joint and not by its own node', () => {
    // Inverse bind matrix: scale by 0.01.
    const inverseBind = new Float32Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
    const hulls = parseGltfHulls(
      glb(
        {
          scenes: [{ nodes: [0, 1] }],
          nodes: [{ mesh: 0, skin: 0, translation: [50, 50, 50] }, { translation: [0, 3, 0] }],
          meshes: [mesh()],
          skins: [{ joints: [1], inverseBindMatrices: 1 }],
          accessors: [
            { componentType: FLOAT, min: [0, 0, 0], max: [100, 100, 100] },
            { componentType: FLOAT, bufferView: 0 },
          ],
          bufferViews: [{ buffer: 0 }],
        },
        new Uint8Array(inverseBind.buffer),
      ),
    );
    expect(hulls.map(extent)).toEqual([{ x: [-1, 0], y: [3, 4], z: [0, 1] }]);
  });

  it('should return nothing for a malformed file or one without meshes', () => {
    expect(parseGltfHulls(new Uint8Array([1, 2, 3]))).toEqual([]);
    expect(parseGltfHulls(gltf({ nodes: [{ name: 'empty' }] }))).toEqual([]);
  });
});
