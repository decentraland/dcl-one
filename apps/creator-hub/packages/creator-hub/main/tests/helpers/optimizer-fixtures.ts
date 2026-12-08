import fs from 'node:fs/promises';
import path from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import sharp from 'sharp';

import { DEFAULT_OPTIMIZE_OPTIONS } from '/shared/types/optimizer';

import { patchGlbImageURIs, readGlbJson } from '../../src/modules/optimizer/glb';
import { compressImage } from '../../src/modules/optimizer/textures';

// Synthetic GLBs built at test time: triangle count, node names and pixels are known, so the invariants (triangles
// unchanged, nodes kept, refs resolve) are assertable without a golden file.

export type Rgba = [number, number, number, number];

// PNGs are written uncompressed so the optimizer's re-encode always has a gain, which supersedes the external texture.
export async function solidPng(color: Rgba, size = 16): Promise<Buffer> {
  return sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: color[0], g: color[1], b: color[2], alpha: color[3] / 255 },
    },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

export async function gradientPng(seed: number, size = 16): Promise<Buffer> {
  const raw = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      raw[i] = (x * 16 + seed * 31) & 255;
      raw[i + 1] = (y * 16 + seed * 7) & 255;
      raw[i + 2] = (x * y + seed * 13) & 255;
      raw[i + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 4 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

export async function optimalPng(seed: number, size = 16): Promise<Buffer> {
  const { data } = await compressImage(
    await gradientPng(seed, size),
    'baseColor',
    'image/png',
    DEFAULT_OPTIMIZE_OPTIONS.textures,
  );
  return data;
}

export type QuadSpec = {
  nodeName: string;
  baseColor: { name: string; png: Buffer };
  normal?: { name: string; png: Buffer };
  emptyNode?: string;
};

export function buildQuad(spec: QuadSpec): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const position = doc
    .createAccessor('POSITION')
    .setType('VEC3')
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]))
    .setBuffer(buffer);
  const uv = doc
    .createAccessor('TEXCOORD_0')
    .setType('VEC2')
    .setArray(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]))
    .setBuffer(buffer);
  const indices = doc
    .createAccessor('indices')
    .setType('SCALAR')
    .setArray(new Uint16Array([0, 1, 2, 0, 2, 3]))
    .setBuffer(buffer);

  const material = doc
    .createMaterial(`${spec.nodeName}_mat`)
    .setBaseColorTexture(
      doc
        .createTexture(spec.baseColor.name)
        .setImage(new Uint8Array(spec.baseColor.png))
        .setMimeType('image/png'),
    );
  if (spec.normal) {
    material.setNormalTexture(
      doc
        .createTexture(spec.normal.name)
        .setImage(new Uint8Array(spec.normal.png))
        .setMimeType('image/png'),
    );
  }

  const primitive = doc
    .createPrimitive()
    .setAttribute('POSITION', position)
    .setAttribute('TEXCOORD_0', uv)
    .setIndices(indices)
    .setMaterial(material);
  const node = doc
    .createNode(spec.nodeName)
    .setMesh(doc.createMesh(spec.nodeName).addPrimitive(primitive));
  const scene = doc.createScene('scene').addChild(node);
  if (spec.emptyNode) scene.addChild(doc.createNode(spec.emptyNode));
  return doc;
}

export function buildPlainMesh(nodeName: string): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const primitive = doc
    .createPrimitive()
    .setAttribute(
      'POSITION',
      doc
        .createAccessor('POSITION')
        .setType('VEC3')
        .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]))
        .setBuffer(buffer),
    )
    .setIndices(
      doc
        .createAccessor('indices')
        .setType('SCALAR')
        .setArray(new Uint16Array([0, 1, 2, 0, 2, 3]))
        .setBuffer(buffer),
    );
  const node = doc.createNode(nodeName).setMesh(doc.createMesh(nodeName).addPrimitive(primitive));
  doc.createScene('scene').addChild(node);
  return doc;
}

const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function buildEmote(clipName = 'Clip'): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();

  const hips = doc.createNode('Avatar_Hips');
  const spine = doc.createNode('Avatar_Spine');
  hips.addChild(spine);
  const armature = doc.createNode('Armature').addChild(hips);
  doc.createScene('scene').addChild(armature);

  doc
    .createSkin('Armature')
    .addJoint(hips)
    .addJoint(spine)
    .setInverseBindMatrices(
      doc
        .createAccessor('ibm')
        .setType('MAT4')
        .setArray(new Float32Array(IDENTITY_MAT4.concat(IDENTITY_MAT4)))
        .setBuffer(buffer),
    );

  const sampler = doc
    .createAnimationSampler()
    .setInput(
      doc
        .createAccessor('time')
        .setType('SCALAR')
        .setArray(new Float32Array([0, 1]))
        .setBuffer(buffer),
    )
    .setOutput(
      doc
        .createAccessor('rotation')
        .setType('VEC4')
        .setArray(new Float32Array([0, 0, 0, 1, 0, 1, 0, 0]))
        .setBuffer(buffer),
    );
  doc
    .createAnimation(clipName)
    .addSampler(sampler)
    .addChannel(
      doc
        .createAnimationChannel()
        .setTargetNode(hips)
        .setTargetPath('rotation')
        .setSampler(sampler),
    );

  return doc;
}

const writerIO = new NodeIO().registerExtensions(ALL_EXTENSIONS);

export async function writeEmbeddedGlb(doc: Document, file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, await writerIO.writeBinary(doc));
}

export async function writeExternalGlb(
  doc: Document,
  file: string,
  images: { uri: string; png: Buffer }[],
): Promise<void> {
  await writeEmbeddedGlb(doc, file);
  const dir = path.dirname(file);
  for (const image of images) {
    const target = path.join(dir, image.uri);
    try {
      await fs.access(target);
    } catch {
      await fs.writeFile(target, image.png);
    }
  }
  await patchGlbImageURIs(file, new Map(images.map((image, index) => [index, image.uri])));
}

export async function createReaderIO(): Promise<NodeIO> {
  return new NodeIO().registerExtensions(ALL_EXTENSIONS);
}

export async function countTriangles(file: string): Promise<number> {
  const json = readGlbJson(await fs.readFile(file));
  if (!json) throw new Error(`${file} is not a GLB`);
  let triangles = 0;
  for (const node of json.nodes ?? []) {
    if (node.mesh === undefined) continue;
    for (const primitive of json.meshes[node.mesh].primitives ?? []) {
      if ((primitive.mode ?? 4) !== 4) continue;
      const accessor =
        primitive.indices !== undefined
          ? json.accessors[primitive.indices]
          : json.accessors[primitive.attributes.POSITION];
      triangles += Math.floor(accessor.count / 3);
    }
  }
  return triangles;
}

export async function glbJson(file: string): Promise<any> {
  const json = readGlbJson(await fs.readFile(file));
  if (!json) throw new Error(`${file} is not a GLB`);
  return json;
}

export async function nodeNames(file: string): Promise<string[]> {
  const json = await glbJson(file);
  return (json.nodes ?? []).map((node: { name?: string }) => node.name ?? '');
}

export async function imageRefs(file: string): Promise<{ resolved: string[]; missing: string[] }> {
  const json = await glbJson(file);
  const resolved: string[] = [];
  const missing: string[] = [];
  for (const image of json.images ?? []) {
    if (typeof image.uri !== 'string') continue;
    const abs = path.resolve(path.dirname(file), decodeURIComponent(image.uri));
    resolved.push(abs);
    try {
      await fs.access(abs);
    } catch {
      missing.push(abs);
    }
  }
  return { resolved, missing };
}

export async function listFiles(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).sort();
  } catch {
    return [];
  }
}
