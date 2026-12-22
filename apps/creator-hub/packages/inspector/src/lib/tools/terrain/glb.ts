import type { ChunkMesh } from './mesh';

/**
 * A minimal binary glTF (GLB) writer: named nodes, one mesh each, split into primitives
 * that share its vertices, each with a metallic-roughness material and an optional
 * external texture; optional vertex colours and texture coordinates. Enough for baked
 * terrain. Every save bakes here, in the terrain worker, straight from typed arrays into one
 * buffer; `@gltf-transform/core` (which scatter uses on the page to read a creator's models)
 * would build a document per chunk first and add its size to the worker.
 *
 * Meshes come in scene axes. glTF is right-handed and every Decentraland client mirrors
 * x when it loads a model (Babylon's loader wraps it in a `__root__` that does exactly
 * that), so x is negated on the way out and each triangle's winding is set to face up in
 * glTF space.
 */

export type GlbTexture = {
  /** Path relative to the model file. No `..`: older Bevy builds can't resolve it. */
  uri: string;
  mimeType: 'image/png' | 'image/jpeg';
};

export type GlbMaterial = {
  name: string;
  /** Linear RGBA, 0..1. Multiplies the texture when there is one. */
  baseColor: [number, number, number, number];
  roughness: number;
  metallic: number;
  texture?: GlbTexture;
  /** A tangent-space normal map; the mesh then needs tangents. */
  normalTexture?: GlbTexture;
  /** `MASK` cuts out fragments under `alphaCutoff`; `BLEND` draws see-through. */
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  alphaCutoff?: number;
  /** Draw both faces, e.g. for grass cards seen from either side. */
  doubleSided?: boolean;
};

/** Some of a node's triangles, drawn with one material. */
export type GlbPart = { indices: Uint32Array; material?: GlbMaterial };

export type GlbNode = {
  name: string;
  /** Its `uvs` become `TEXCOORD_0` and its `colors` `COLOR_0`, which glTF multiplies in. */
  mesh: ChunkMesh & { tangents?: Float32Array };
  /** The mesh's triangles split by material; without it, all of them with `material`. */
  parts?: GlbPart[];
  material?: GlbMaterial;
  /** Where the node sits in the model, in scene axes. */
  translation?: { x: number; y: number; z: number };
};

/**
 * One animated property of a node: keyframe times in seconds and a value per time (three
 * numbers each; translations in scene axes). Every client plays a model's first clip, looping,
 * unless the scene's own `Animator` says otherwise.
 */
export type GlbChannel = {
  node: number;
  path: 'translation' | 'scale';
  interpolation: 'LINEAR' | 'STEP';
  times: number[];
  values: number[];
};

export type GlbAnimation = { name: string; channels: GlbChannel[] };

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const FLOAT = 5126;
const UNSIGNED_BYTE = 5121;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const REPEAT = 10497;
const LINEAR = 9729;
const LINEAR_MIPMAP_LINEAR = 9987;

const align4 = (n: number) => (n + 3) & ~3;

export function writeGlb(
  nodes: GlbNode[],
  generator = 'Decentraland Creator Hub terrain',
  animation?: GlbAnimation,
  /** Data of the tool's own, kept in the model's root `extras`; viewers ignore it. */
  extras?: Record<string, unknown>,
): Uint8Array {
  const views: Array<{ bytes: Uint8Array; target?: number }> = [];
  const json: any = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: [],
    meshes: [],
    accessors: [],
    bufferViews: [],
    buffers: [],
    ...(extras ? { extras } : {}),
  };
  const materials: GlbMaterial[] = [];
  const textures: GlbTexture[] = [];

  const addView = (bytes: Uint8Array, target?: number) => {
    views.push({ bytes, target });
    return views.length - 1;
  };

  const materialIndex = (material: GlbMaterial) => {
    let index = materials.findIndex(m => m.name === material.name);
    if (index < 0) {
      materials.push(material);
      index = materials.length - 1;
      for (const texture of [material.texture, material.normalTexture]) {
        if (texture && !textures.some(t => t.uri === texture.uri)) textures.push(texture);
      }
    }
    return index;
  };

  for (const node of nodes) {
    const { positions, normals } = toGltfSpace(node.mesh);
    const vertexCount = positions.length / 3;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < positions.length; v += 3) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], positions[v + a]);
        max[a] = Math.max(max[a], positions[v + a]);
      }
    }
    const attributes: Record<string, number> = {};
    attributes.POSITION = json.accessors.length;
    json.accessors.push({
      bufferView: addView(new Uint8Array(positions.buffer), ARRAY_BUFFER),
      componentType: FLOAT,
      count: vertexCount,
      type: 'VEC3',
      min,
      max,
    });
    attributes.NORMAL = json.accessors.length;
    json.accessors.push({
      bufferView: addView(new Uint8Array(normals.buffer), ARRAY_BUFFER),
      componentType: FLOAT,
      count: vertexCount,
      type: 'VEC3',
    });
    const { uvs, colors: colorValues, tangents } = node.mesh;
    if (uvs) {
      attributes.TEXCOORD_0 = json.accessors.length;
      json.accessors.push({
        bufferView: addView(
          new Uint8Array(uvs.buffer, uvs.byteOffset, uvs.byteLength),
          ARRAY_BUFFER,
        ),
        componentType: FLOAT,
        count: vertexCount,
        type: 'VEC2',
      });
    }
    if (tangents) {
      const mirrored = tangents.slice();
      // x is mirrored like the positions; w flips with the handedness.
      for (let v = 0; v < mirrored.length; v += 4) {
        mirrored[v] = -mirrored[v];
        mirrored[v + 3] = -mirrored[v + 3];
      }
      attributes.TANGENT = json.accessors.length;
      json.accessors.push({
        bufferView: addView(new Uint8Array(mirrored.buffer), ARRAY_BUFFER),
        componentType: FLOAT,
        count: vertexCount,
        type: 'VEC4',
      });
    }
    if (colorValues) {
      const colors = new Uint8Array(vertexCount * 4);
      for (let i = 0; i < colors.length; i++) {
        colors[i] = Math.round(Math.min(1, Math.max(0, colorValues[i])) * 255);
      }
      attributes.COLOR_0 = json.accessors.length;
      json.accessors.push({
        bufferView: addView(colors, ARRAY_BUFFER),
        componentType: UNSIGNED_BYTE,
        normalized: true,
        count: vertexCount,
        type: 'VEC4',
      });
    }

    const parts = node.parts ?? [{ indices: node.mesh.indices, material: node.material }];
    const primitives = parts.map(part => {
      const indices = windUp(positions, normals, part.indices);
      const small = vertexCount <= 0xffff;
      const indexArray = small ? Uint16Array.from(indices) : indices;
      const primitive: any = { attributes: { ...attributes }, indices: json.accessors.length };
      json.accessors.push({
        bufferView: addView(
          new Uint8Array(indexArray.buffer, indexArray.byteOffset, indexArray.byteLength),
          ELEMENT_ARRAY_BUFFER,
        ),
        componentType: small ? UNSIGNED_SHORT : UNSIGNED_INT,
        count: indices.length,
        type: 'SCALAR',
      });
      if (part.material) primitive.material = materialIndex(part.material);
      return primitive;
    });
    json.meshes.push({ name: node.name, primitives });
    const gltfNode: any = { name: node.name, mesh: json.meshes.length - 1 };
    if (node.translation) {
      const { x, y, z } = node.translation;
      gltfNode.translation = [-x, y, z];
    }
    json.nodes.push(gltfNode);
  }

  if (materials.length > 0) {
    json.materials = materials.map(m => {
      const pbr: any = {
        baseColorFactor: m.baseColor,
        metallicFactor: m.metallic,
        roughnessFactor: m.roughness,
      };
      if (m.texture) {
        pbr.baseColorTexture = { index: textures.findIndex(t => t.uri === m.texture!.uri) };
      }
      const material: any = { name: m.name, pbrMetallicRoughness: pbr };
      if (m.normalTexture) {
        material.normalTexture = {
          index: textures.findIndex(t => t.uri === m.normalTexture!.uri),
        };
      }
      if (m.alphaMode && m.alphaMode !== 'OPAQUE') material.alphaMode = m.alphaMode;
      if (m.alphaMode === 'MASK') material.alphaCutoff = m.alphaCutoff ?? 0.5;
      if (m.doubleSided) material.doubleSided = true;
      return material;
    });
  }
  if (animation) {
    const samplers: any[] = [];
    const channels = animation.channels.map(channel => {
      const times = Float32Array.from(channel.times);
      const values = Float32Array.from(channel.values);
      if (channel.path === 'translation') {
        for (let i = 0; i < values.length; i += 3) values[i] = -values[i];
      }
      const input = json.accessors.length;
      json.accessors.push({
        bufferView: addView(new Uint8Array(times.buffer)),
        componentType: FLOAT,
        count: times.length,
        type: 'SCALAR',
        min: [Math.min(...channel.times)],
        max: [Math.max(...channel.times)],
      });
      const output = json.accessors.length;
      json.accessors.push({
        bufferView: addView(new Uint8Array(values.buffer)),
        componentType: FLOAT,
        count: times.length,
        type: 'VEC3',
      });
      samplers.push({ input, output, interpolation: channel.interpolation });
      return { sampler: samplers.length - 1, target: { node: channel.node, path: channel.path } };
    });
    json.animations = [{ name: animation.name, samplers, channels }];
  }
  if (textures.length > 0) {
    json.samplers = [
      { magFilter: LINEAR, minFilter: LINEAR_MIPMAP_LINEAR, wrapS: REPEAT, wrapT: REPEAT },
    ];
    json.images = textures.map(t => ({ uri: t.uri, mimeType: t.mimeType }));
    json.textures = textures.map((_, i) => ({ sampler: 0, source: i }));
  }

  let offset = 0;
  for (const view of views) {
    json.bufferViews.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: view.bytes.byteLength,
      ...(view.target ? { target: view.target } : {}),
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

/** A binary glTF's JSON, or null when the bytes are not one. */
export function readGlbJson(bytes: Uint8Array): Record<string, unknown> | null {
  if (bytes.byteLength < 20) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC || dv.getUint32(16, true) !== CHUNK_JSON) return null;
  try {
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + dv.getUint32(12, true))),
    );
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** Mirror x into glTF space and wind every triangle to face the way its normals point. */
export function toGltfSpace(mesh: ChunkMesh): ChunkMesh {
  const positions = mesh.positions.slice();
  const normals = mesh.normals.slice();
  for (let v = 0; v < positions.length; v += 3) {
    positions[v] = -positions[v];
    normals[v] = -normals[v];
  }
  return { ...mesh, positions, normals, indices: windUp(positions, normals, mesh.indices) };
}

/**
 * A copy of `indices` with every triangle facing the way its vertices' normals point on
 * average: up for the ground, sideways for a wall.
 */
function windUp(positions: Float32Array, normals: Float32Array, source: Uint32Array): Uint32Array {
  const indices = source.slice();
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const ab = [0, 1, 2].map(k => positions[b + k] - positions[a + k]);
    const ac = [0, 1, 2].map(k => positions[c + k] - positions[a + k]);
    const face = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    let facing = 0;
    for (let k = 0; k < 3; k++)
      facing += face[k] * (normals[a + k] + normals[b + k] + normals[c + k]);
    if (facing < 0) {
      indices[t + 1] = source[t + 2];
      indices[t + 2] = source[t + 1];
    }
  }
  return indices;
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
