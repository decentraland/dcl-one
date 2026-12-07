import type { ChunkMesh } from './mesh';

/**
 * A minimal binary glTF (GLB) writer: named nodes, one mesh each, an optional
 * metallic-roughness colour. Enough for baked terrain; no dependency.
 *
 * Meshes come in scene axes. glTF is right-handed and every Decentraland client mirrors
 * x when it loads a model (Babylon's loader wraps it in a `__root__` that does exactly
 * that), so x is negated on the way out and each triangle's winding is set to face up in
 * glTF space.
 */

export type GlbMaterial = {
  name: string;
  /** Linear RGBA, 0..1. */
  baseColor: [number, number, number, number];
  roughness: number;
  metallic: number;
};

export type GlbNode = {
  name: string;
  mesh: ChunkMesh;
  material?: GlbMaterial;
};

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const FLOAT = 5126;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

const align4 = (n: number) => (n + 3) & ~3;

export function writeGlb(
  nodes: GlbNode[],
  generator = 'Decentraland Creator Hub terrain',
): Uint8Array {
  const views: Array<{ bytes: Uint8Array; target: number }> = [];
  const json: any = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: [],
    meshes: [],
    accessors: [],
    bufferViews: [],
    buffers: [],
  };
  const materials: GlbMaterial[] = [];

  const addView = (bytes: Uint8Array, target: number) => {
    views.push({ bytes, target });
    return views.length - 1;
  };

  for (const node of nodes) {
    const { positions, normals, indices } = toGltfSpace(node.mesh);
    const vertexCount = positions.length / 3;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < positions.length; v += 3) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], positions[v + a]);
        max[a] = Math.max(max[a], positions[v + a]);
      }
    }
    const positionAccessor = json.accessors.length;
    json.accessors.push({
      bufferView: addView(new Uint8Array(positions.buffer), ARRAY_BUFFER),
      componentType: FLOAT,
      count: vertexCount,
      type: 'VEC3',
      min,
      max,
    });
    const normalAccessor = json.accessors.length;
    json.accessors.push({
      bufferView: addView(new Uint8Array(normals.buffer), ARRAY_BUFFER),
      componentType: FLOAT,
      count: vertexCount,
      type: 'VEC3',
    });
    const small = vertexCount <= 0xffff;
    const indexArray = small ? Uint16Array.from(indices) : indices;
    const indexAccessor = json.accessors.length;
    json.accessors.push({
      bufferView: addView(
        new Uint8Array(indexArray.buffer, indexArray.byteOffset, indexArray.byteLength),
        ELEMENT_ARRAY_BUFFER,
      ),
      componentType: small ? UNSIGNED_SHORT : UNSIGNED_INT,
      count: indices.length,
      type: 'SCALAR',
    });

    const primitive: any = {
      attributes: { POSITION: positionAccessor, NORMAL: normalAccessor },
      indices: indexAccessor,
    };
    if (node.material) {
      let materialIndex = materials.findIndex(m => m.name === node.material!.name);
      if (materialIndex < 0) {
        materials.push(node.material);
        materialIndex = materials.length - 1;
      }
      primitive.material = materialIndex;
    }
    json.meshes.push({ name: node.name, primitives: [primitive] });
    json.nodes.push({ name: node.name, mesh: json.meshes.length - 1 });
  }

  if (materials.length > 0) {
    json.materials = materials.map(m => ({
      name: m.name,
      pbrMetallicRoughness: {
        baseColorFactor: m.baseColor,
        metallicFactor: m.metallic,
        roughnessFactor: m.roughness,
      },
    }));
  }

  let offset = 0;
  for (const view of views) {
    json.bufferViews.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: view.bytes.byteLength,
      target: view.target,
    });
    offset = align4(offset + view.bytes.byteLength);
  }
  const binLength = offset;
  json.buffers.push({ byteLength: binLength });

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = align4(jsonBytes.byteLength);
  const total = 12 + 8 + jsonLength + 8 + binLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLength, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonLength);
  const binStart = 20 + jsonLength;
  dv.setUint32(binStart, binLength, true);
  dv.setUint32(binStart + 4, CHUNK_BIN, true);
  views.forEach((view, i) => out.set(view.bytes, binStart + 8 + json.bufferViews[i].byteOffset));
  return out;
}

/** Mirror x into glTF space and wind every triangle to face +y there. */
export function toGltfSpace(mesh: ChunkMesh): ChunkMesh {
  const positions = mesh.positions.slice();
  const normals = mesh.normals.slice();
  for (let v = 0; v < positions.length; v += 3) {
    positions[v] = -positions[v];
    normals[v] = -normals[v];
  }
  const indices = mesh.indices.slice();
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const abx = positions[b] - positions[a];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acz = positions[c + 2] - positions[a + 2];
    // y of (b - a) × (c - a)
    if (abz * acx - abx * acz < 0) {
      indices[t + 1] = mesh.indices[t + 2];
      indices[t + 2] = mesh.indices[t + 1];
    }
  }
  return { positions, normals, indices };
}

/** FNV-1a over the bytes, as 8 hex digits: names a baked file after its content. */
export function contentHash(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
