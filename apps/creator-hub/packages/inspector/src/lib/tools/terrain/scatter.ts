import type { Document, Node } from '@gltf-transform/core';
import { Format, WebIO, getBounds } from '@gltf-transform/core';

import type { Coords, TerrainField } from './field';
import { t } from '../../i18n';
import { CELL_HOLE, PARCEL_SIZE, parcelKey } from './field';
import type { ScatterCopy, ScatterModel } from './codec';
import { CHUNK_DIR, scatterChunkPath } from './codec';
import { contentHash } from './glb';
import { VISIBLE_LIFT, chunkOrigin } from './mesh';
import type { WaterProbe } from './water';
import { fitsWater, noWater, standingHeight } from './water';

/** Where scattered models and the images they share live. */
export const SCATTER_DIR = `${CHUNK_DIR}/scatter`;
/** How far a copy sinks into the ground, so its base never floats on a slope. */
const SINK = 0.05;
/** Square metres the model's `density` counts copies over. */
const DENSITY_AREA = 10;
/** Closest two copies may stand, as a share of the spacing their density gives. */
const MIN_SPACING = 0.7;

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/** A model file and what it needs, as read once for every bake of a session. */
export type ScatterSource = {
  json: any;
  resources: Record<string, Uint8Array<ArrayBuffer>>;
  /** Triangles in one copy. */
  triangles: number;
  /** How far the model reaches sideways from its origin at scale 1, whichever way it turns. */
  reach: number;
  /** How far any of it is from its origin at scale 1: the reach once it leans with a slope. */
  extent: number;
};

/** Every copy in the scene, by parcel key, in the parcel's own space. */
export type ScatterCopies = Map<string, ScatterCopy[]>;

const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

export function parseGlb(bytes: Uint8Array): { json: any; bin: Uint8Array<ArrayBuffer> | null } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error(t('Not a GLB file'));
  let json: any = null;
  let bin: Uint8Array<ArrayBuffer> | null = null;
  let at = 12;
  while (at + 8 <= bytes.byteLength) {
    const length = dv.getUint32(at, true);
    const type = dv.getUint32(at + 4, true);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(body));
    else if (type === CHUNK_BIN) bin = body.slice();
    at += 8 + length;
  }
  if (!json) throw new Error(t('The GLB has no JSON chunk'));
  return { json, bin };
}

/**
 * Read a scene model for scattering: a `.glb` or `.gltf` and the files it names beside it.
 * Refuses rigged or animated models: a scattered copy is a still, baked prop.
 */
export async function readScatterSource(
  src: string,
  read: (path: string) => Promise<Uint8Array | null>,
): Promise<ScatterSource> {
  const bytes = await read(src);
  if (!bytes) throw new Error(t('{src} could not be read', { src }));
  const { json, bin } = /\.glb$/i.test(src)
    ? parseGlb(bytes)
    : { json: JSON.parse(new TextDecoder().decode(bytes)), bin: null };
  const resources: Record<string, Uint8Array<ArrayBuffer>> = {};
  const base = folderOf(src);
  for (const [i, buffer] of (json.buffers ?? []).entries()) {
    if (buffer.uri === undefined) {
      if (!bin) throw new Error(t('{src} has no binary chunk', { src }));
      buffer.uri = '@glb.bin';
      resources['@glb.bin'] = bin;
    } else if (buffer.uri.startsWith('data:')) {
      throw new Error(t('{src} embeds buffer {i} as a data URI; export it as a GLB', { src, i }));
    } else {
      const file = await read(base + decodeURIComponent(buffer.uri));
      if (!file)
        throw new Error(t('{src} needs {uri}, which is missing', { src, uri: buffer.uri }));
      resources[buffer.uri] = new Uint8Array(file);
    }
  }
  for (const image of json.images ?? []) {
    if (image.uri === undefined || image.uri.startsWith('data:')) continue;
    const file = await read(base + decodeURIComponent(image.uri));
    if (!file) throw new Error(t('{src} needs {uri}, which is missing', { src, uri: image.uri }));
    resources[image.uri] = new Uint8Array(file);
  }
  const document = await new WebIO().readJSON({ json, resources });
  const root = document.getRoot();
  if (root.listSkins().length > 0 || root.listAnimations().length > 0) {
    throw new Error(t('Only still models can be scattered; this one is rigged or animated'));
  }
  return { json, resources, triangles: countTriangles(document), ...reachOf(document) };
}

function reachOf(document: Document): { reach: number; extent: number } {
  const scene = document.getRoot().getDefaultScene() ?? document.getRoot().listScenes()[0];
  if (!scene) return { reach: 0, extent: 0 };
  const { min, max } = getBounds(scene);
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return { reach: 0, extent: 0 };
  const [x, y, z] = [0, 1, 2].map(axis => Math.max(Math.abs(min[axis]), Math.abs(max[axis])));
  return { reach: Math.hypot(x, z), extent: Math.hypot(x, y, z) };
}

/**
 * How far a copy of `model` may reach past its spot at scale 1: sideways, or anywhere once
 * it leans with the ground, since tilting swings its top out over the slope.
 */
export function copyReach(model: ScatterModel, source: Pick<ScatterSource, 'reach' | 'extent'>) {
  return model.lean || model.tiltMax > 0 ? source.extent : source.reach;
}

/** Whether a copy reaching `reach` sideways from (x, z) stays on the scene's own ground. */
export function fitsInScene(field: TerrainField, x: number, z: number, reach: number): boolean {
  if (!field.containsPoint(x, z)) return false;
  if (reach <= 0) return true;
  for (const dx of [-reach, 0, reach]) {
    for (const dz of [-reach, 0, reach]) {
      if (!field.containsPoint(x + dx, z + dz)) return false;
    }
  }
  return true;
}

function countTriangles(document: Document): number {
  let triangles = 0;
  const scene = document.getRoot().getDefaultScene() ?? document.getRoot().listScenes()[0];
  scene?.traverse(node => {
    for (const primitive of node.getMesh()?.listPrimitives() ?? []) {
      if (primitive.getMode() !== 4) continue; // TRIANGLES
      const count =
        primitive.getIndices()?.getCount() ?? primitive.getAttribute('POSITION')?.getCount() ?? 0;
      triangles += Math.floor(count / 3);
    }
  });
  return triangles;
}

/** A seeded pseudo-random source in 0..1, so tests and strokes can repeat. */
export function randomSource(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

const sceneOf = (field: TerrainField, parcel: Coords, copy: ScatterCopy) => {
  const origin = chunkOrigin(field, parcel);
  return { x: origin.x + copy.x, z: origin.z + copy.z };
};

/** Every copy's scene position, for spacing checks and the cursor. */
export function copiesNear(
  field: TerrainField,
  copies: ScatterCopies,
  center: { x: number; z: number },
  radius: number,
): Array<{ x: number; z: number; model: number; scale: number }> {
  const out: Array<{ x: number; z: number; model: number; scale: number }> = [];
  for (const parcel of field.layout.parcels) {
    const origin = chunkOrigin(field, parcel);
    if (
      center.x + radius < origin.x ||
      center.x - radius > origin.x + PARCEL_SIZE ||
      center.z + radius < origin.z ||
      center.z - radius > origin.z + PARCEL_SIZE
    ) {
      continue;
    }
    for (const copy of copies.get(parcelKey(parcel)) ?? []) {
      const p = sceneOf(field, parcel, copy);
      if (Math.hypot(p.x - center.x, p.z - center.z) <= radius)
        out.push({ ...p, model: copy.model, scale: copy.scale });
    }
  }
  return out;
}

/** A model the scatter brush mixes in: its number, settings and sideways reach at scale 1. */
export type ScatterPick = { index: number; model: ScatterModel; reach: number };

const DEG = Math.PI / 180;

/**
 * Clearance from a copy of a model the brush is not placing, as a share of the two copies'
 * reach: they may stand close, as a fern under a tree, but not inside each other's trunk.
 */
const OTHER_MODEL_CLEARANCE = 0.3;

/** Tries a dab makes at least, whatever the density. */
const MIN_DAB_TRIES = 12;

/** How many copies one dab of the mix holds at most inside its circle. */
export function scatterTarget(radius: number, strength: number, mix: ScatterPick[]): number {
  if (mix.length === 0) return 0;
  const totalWeight = mix.reduce((n, p) => n + p.model.weight, 0);
  const mixed = mix.reduce((n, p) => n + p.model.density * p.model.weight, 0) / totalWeight;
  const density = mixed * Math.max(0.05, strength);
  return Math.ceil(((Math.PI * radius * radius) / DENSITY_AREA) * density);
}

/**
 * One dab of the scatter brush: add copies inside the circle until the mixed models'
 * density is reached, never closer to another copy of them than its spacing allows, nor
 * inside a copy of another model. Only the mixed models' copies count toward the density, so
 * ferns fill in under trees. At most `budget` copies go in, so a held brush fills over time.
 * Each copy's model is picked by weight, its heading, lean and size by its model's ranges. A
 * copy goes only where `allowed` says (masks: locked ground, slope, layers, holes). Returns
 * the parcels that gained a copy, and how many it placed.
 */
export function scatterDab(
  field: TerrainField,
  copies: ScatterCopies,
  center: { x: number; z: number },
  radius: number,
  strength: number,
  mix: ScatterPick[],
  random: () => number,
  allowed: (x: number, z: number, model: number) => boolean = () => true,
  budget = Infinity,
  reachOf: (model: number) => number = () => 0,
): Coords[] & { placed?: number } {
  if (mix.length === 0 || budget < 1) return Object.assign([], { placed: 0 });
  const totalWeight = mix.reduce((n, p) => n + p.model.weight, 0);
  const mixed = mix.reduce((n, p) => n + p.model.density * p.model.weight, 0) / totalWeight;
  const density = mixed * Math.max(0.05, strength);
  const spacing = Math.sqrt(DENSITY_AREA / density) * MIN_SPACING;
  const area = Math.PI * radius * radius;
  // A sparse model gets only a couple of tries a dab: give it enough that a held brush places
  // its first copy at once instead of a few dabs later.
  const tries = Math.max(MIN_DAB_TRIES, Math.ceil((area / DENSITY_AREA) * density * 2));
  const brushModels = new Set(mix.map(p => p.index));
  const widest = Math.max(...mix.map(p => p.reach * p.model.scaleMax));
  const nearby = copiesNear(field, copies, center, radius + Math.max(spacing, widest * 2));
  const target = Math.ceil((area / DENSITY_AREA) * density);
  let inside = nearby.filter(
    p => brushModels.has(p.model) && Math.hypot(p.x - center.x, p.z - center.z) <= radius,
  ).length;
  let placed = 0;
  const tooClose = (x: number, z: number, reach: number) =>
    nearby.some(p => {
      const d = Math.hypot(p.x - x, p.z - z);
      if (brushModels.has(p.model)) return d < spacing;
      return d < OTHER_MODEL_CLEARANCE * (reach + reachOf(p.model) * p.scale);
    });
  const changed = new Map<string, Coords>();
  const pick = () => {
    let r = random() * totalWeight;
    for (const p of mix) {
      r -= p.model.weight;
      if (r <= 0) return p;
    }
    return mix[mix.length - 1];
  };
  for (let i = 0; i < tries && inside < target && placed < budget; i++) {
    const angle = random() * Math.PI * 2;
    const distance = Math.sqrt(random()) * radius;
    const x = center.x + Math.cos(angle) * distance;
    const z = center.z + Math.sin(angle) * distance;
    const { index, model, reach } = pick();
    let scale = model.scaleMin + random() * (model.scaleMax - model.scaleMin);
    // Near the scene's edge a copy too big to fit tries its smallest size before giving up.
    if (!fitsInScene(field, x, z, reach * scale)) scale = model.scaleMin;
    if (!fitsInScene(field, x, z, reach * scale)) continue;
    if (tooClose(x, z, reach * scale)) continue;
    if (!allowed(x, z, index)) continue;
    const cell = {
      col: Math.min(field.cellColumns - 1, Math.floor((x - field.xOf(0)) / field.cellSize)),
      row: Math.min(field.cellRows - 1, Math.floor((z - field.zOf(0)) / field.cellSize)),
    };
    if (!field.ownsCell(cell.col, cell.row)) continue;
    const parcel = field.parcelOfCell(cell.col, cell.row);
    const origin = chunkOrigin(field, parcel);
    const key = parcelKey(parcel);
    const list = copies.get(key) ?? [];
    list.push({
      model: index,
      x: x - origin.x,
      z: z - origin.z,
      turn: (random() - 0.5) * model.turnMax * DEG,
      scale,
      tilt: random() * model.tiltMax * DEG,
      tiltDir: random() * Math.PI * 2,
    });
    copies.set(key, list);
    nearby.push({ x, z, model: index, scale });
    inside++;
    placed++;
    changed.set(key, parcel);
  }
  return Object.assign([...changed.values()], { placed });
}

/**
 * Remove copies inside the circle: of the given models, or of every model when it is null,
 * where `allowed` says (masks).
 */
export function eraseCopies(
  field: TerrainField,
  copies: ScatterCopies,
  center: { x: number; z: number },
  radius: number,
  models: ReadonlySet<number> | null,
  allowed: (x: number, z: number) => boolean = () => true,
): Coords[] {
  const changed: Coords[] = [];
  for (const parcel of field.layout.parcels) {
    const key = parcelKey(parcel);
    const list = copies.get(key);
    if (!list) continue;
    const kept = list.filter(copy => {
      if (models !== null && !models.has(copy.model)) return true;
      const p = sceneOf(field, parcel, copy);
      if (Math.hypot(p.x - center.x, p.z - center.z) > radius) return true;
      return !allowed(p.x, p.z);
    });
    if (kept.length !== list.length) {
      copies.set(key, kept);
      changed.push(parcel);
    }
  }
  return changed;
}

/**
 * Remove copies that reach past the scene's parcels: their model's sideways reach, times
 * their scale, must stay inside as {@link scatterDab} keeps new ones. Copies of a model whose
 * reach is not known are kept. Returns the parcels that lost copies and how many went.
 */
export function dropOutside(
  field: TerrainField,
  copies: ScatterCopies,
  reachOf: (model: number) => number | undefined,
): { parcels: Coords[]; dropped: number } {
  const parcels: Coords[] = [];
  let dropped = 0;
  for (const parcel of field.layout.parcels) {
    const key = parcelKey(parcel);
    const list = copies.get(key);
    if (!list) continue;
    const kept = list.filter(copy => {
      const reach = reachOf(copy.model);
      if (reach === undefined) return true;
      const p = sceneOf(field, parcel, copy);
      return fitsInScene(field, p.x, p.z, reach * copy.scale);
    });
    if (kept.length === list.length) continue;
    dropped += list.length - kept.length;
    copies.set(key, kept);
    parcels.push(parcel);
  }
  return { parcels, dropped };
}

/** Copies of a removed model go; later models' numbers shift down one. */
export function dropModel(copies: ScatterCopies, index: number): Coords[] {
  const changed: Coords[] = [];
  for (const [key, list] of copies) {
    if (!list.some(c => c.model >= index)) continue;
    copies.set(
      key,
      list
        .filter(c => c.model !== index)
        .map(c => (c.model > index ? { ...c, model: c.model - 1 } : c)),
    );
    const [x, y] = key.split(',').map(Number);
    changed.push({ x, y });
  }
  return changed;
}

type Quat = [number, number, number, number];

const multiply = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** The rotation that turns +y onto the unit vector `n`. */
function upTo(n: [number, number, number]): Quat {
  const w = 1 + n[1];
  if (w < 1e-6) return [1, 0, 0, 0];
  const q: Quat = [n[2], 0, -n[0], w];
  const length = Math.hypot(...q);
  return q.map(v => v / length) as Quat;
}

function groundNormal(field: TerrainField, x: number, z: number): [number, number, number] {
  const d = field.cellSize;
  const dx = (field.sample(x + d, z) - field.sample(x - d, z)) / (2 * d);
  const dz = (field.sample(x, z + d) - field.sample(x, z - d)) / (2 * d);
  const length = Math.hypot(dx, 1, dz);
  return [-dx / length, 1 / length, -dz / length];
}

/** A copy of a node tree that shares its meshes, so a mesh is stored once however many copies. */
function copyTree(document: Document, node: Node): Node {
  const copy = document
    .createNode(node.getName())
    .setTranslation(node.getTranslation())
    .setRotation(node.getRotation())
    .setScale(node.getScale())
    .setMesh(node.getMesh());
  for (const child of node.listChildren()) copy.addChild(copyTree(document, child));
  return copy;
}

const extensionOf = (mimeType: string) =>
  mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1] || 'png';

export type BakedScatter = {
  path: string;
  bytes: Uint8Array;
  /** Images the model needs beside it, shared by every parcel's file of this model. */
  files: Record<string, Uint8Array>;
  triangles: number;
};

/** Where a baked copy stands: its holder node in the model file, x mirrored as glTF keeps it. */
export type ScatterPlacement = {
  copy: ScatterCopy;
  translation: [number, number, number];
  rotation: Quat;
  scale: number;
};

/**
 * Where each of a parcel's copies of one model stands as it would be baked now. A copy over a
 * hole would hang in the air, and one where its water setting doesn't fit (a tree in the lake,
 * a reed far from it) would look wrong; each is left out, stays in the source and returns once
 * that changes.
 */
export function placeScatter(
  field: TerrainField,
  parcel: Coords,
  index: number,
  model: ScatterModel,
  copies: ScatterCopy[],
  water: WaterProbe = noWater,
): ScatterPlacement[] {
  const origin = chunkOrigin(field, parcel);
  const out: ScatterPlacement[] = [];
  for (const copy of copies) {
    if (copy.model !== index) continue;
    const x = origin.x + copy.x;
    const z = origin.z + copy.z;
    if (field.hasFlagAt(x, z, CELL_HOLE)) continue;
    if (!fitsWater(water, model.water, x, z)) continue;
    const floats = model.water === 'floating';
    const y = standingHeight(field, water, model.water, x, z) + VISIBLE_LIFT - (floats ? 0 : SINK);
    // Clients mirror x when they load a glTF model, so positions and turns go out mirrored.
    const yaw: Quat = [0, Math.sin(-copy.turn / 2), 0, Math.cos(-copy.turn / 2)];
    let rotation = yaw;
    if (model.lean) {
      const n = groundNormal(field, x, z);
      if (!floats) rotation = multiply(upTo([-n[0], n[1], n[2]]), yaw);
    }
    if (copy.tilt > 0) {
      // A lean toward `tiltDir` turns about the level axis across it, mirrored like the rest.
      const s = Math.sin(copy.tilt / 2);
      const axis = [-Math.sin(copy.tiltDir), Math.cos(copy.tiltDir)];
      rotation = multiply([-axis[0] * s, 0, axis[1] * s, Math.cos(copy.tilt / 2)], rotation);
    }
    out.push({ copy, translation: [-copy.x, y, copy.z], rotation, scale: copy.scale });
  }
  return out;
}

/**
 * A placement in scene space, as the transform of an entity holding the source model: the
 * baked file's holder node seen through the client's x mirror, moved to the parcel's corner.
 */
export function placementInScene(field: TerrainField, parcel: Coords, placed: ScatterPlacement) {
  const origin = chunkOrigin(field, parcel);
  const [x, y, z] = placed.translation;
  const [qx, qy, qz, qw] = placed.rotation;
  const s = placed.scale;
  return {
    position: { x: origin.x - x, y, z: origin.z + z },
    rotation: { x: qx, y: -qy, z: -qz, w: qw },
    scale: { x: s, y: s, z: s },
  };
}

/**
 * One parcel's copies of one model as a single model file: the source's node tree once
 * per copy, its meshes, materials and buffers stored once and its images beside it. Copies
 * stand on the ground as it is now, so scatter follows later sculpting. Null with no copies.
 */
export async function bakeScatter(
  field: TerrainField,
  parcel: Coords,
  index: number,
  model: ScatterModel,
  source: ScatterSource,
  copies: ScatterCopy[],
  water: WaterProbe = noWater,
): Promise<BakedScatter | null> {
  const mine = placeScatter(field, parcel, index, model, copies, water);
  if (mine.length === 0) return null;
  const document = await new WebIO().readJSON({
    json: structuredClone(source.json),
    resources: { ...source.resources },
  });
  const root = document.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) throw new Error(t('{src} has no scene', { src: model.src }));
  const originals = scene.listChildren();
  for (const node of originals) scene.removeChild(node);

  mine.forEach((placed, i) => {
    const holder = document
      .createNode(`copy_${i}`)
      .setTranslation(placed.translation)
      .setRotation(placed.rotation)
      .setScale([placed.scale, placed.scale, placed.scale]);
    for (const node of originals) holder.addChild(i === 0 ? node : copyTree(document, node));
    scene.addChild(holder);
  });

  // One buffer, so the file is a GLB with a single binary chunk.
  const buffers = root.listBuffers();
  for (const accessor of root.listAccessors()) accessor.setBuffer(buffers[0]);
  for (const extra of buffers.slice(1)) extra.dispose();
  // Images keep fixed names, so every parcel's file of this model points at the same ones.
  root.listTextures().forEach((texture, i) => {
    texture.setURI(`${model.id}-${i}.${extensionOf(texture.getMimeType())}`);
  });

  const { json, resources } = await new WebIO().writeJSON(document, { format: Format.GLTF });
  const files: Record<string, Uint8Array> = {};
  for (const image of json.images ?? []) {
    if (image.uri && resources[image.uri])
      files[`${SCATTER_DIR}/${image.uri}`] = resources[image.uri];
  }
  const binUri = json.buffers?.[0]?.uri;
  const bin = binUri ? resources[binUri] : new Uint8Array();
  if (json.buffers?.[0]) delete json.buffers[0].uri;
  const bytes = writeGlbChunks(json, bin);
  return {
    path: scatterChunkPath(parcel, model.id, contentHash(bytes)),
    bytes,
    files,
    triangles: source.triangles * mine.length,
  };
}

function writeGlbChunks(json: unknown, bin: Uint8Array): Uint8Array {
  const pad = (n: number) => (4 - (n % 4)) % 4;
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = jsonBytes.length + pad(jsonBytes.length);
  const binLength = bin.length + pad(bin.length);
  const total = 12 + 8 + jsonLength + (bin.length > 0 ? 8 + binLength : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLength, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLength);
  if (bin.length > 0) {
    const at = 20 + jsonLength;
    dv.setUint32(at, binLength, true);
    dv.setUint32(at + 4, CHUNK_BIN, true);
    out.set(bin, at + 8);
  }
  return out;
}
