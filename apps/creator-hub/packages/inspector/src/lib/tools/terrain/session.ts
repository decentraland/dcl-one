import type { Entity } from '@dcl/ecs';

import type { ToolPointerEvent } from '../../renderer/types';
import type { EcsEdit, ToolContext, ToolSession } from '../types';
import type { Coords, EdgeSettings } from './field';
import { CELLS_PER_PARCEL, MAX_PAINT_LAYERS, TerrainField, parcelKey } from './field';
import type { Brush, BrushKind } from './brush';
import { applyBrush, applyPaint, fillHeight } from './brush';
import { raycastTerrain } from './ray';
import {
  VISIBLE_LIFT,
  buildChunkMesh,
  chunkOrigin,
  chunkUvs,
  splitByPaint,
  triangleCount,
} from './mesh';
import { bakeChunk } from './bake';
import type { PaintLayer, TerrainSettings } from './codec';
import { STARTER_LAYERS, starterTextureBytes } from './layers';
import { readImageInfo, textureProblem } from './image';
import {
  canAddLayer,
  canRemoveLayer,
  clampPaint,
  cleanLayerName,
  layerTexturePath,
  newLayerId,
  parcelsUsingLayer,
  removePaintLayer,
} from './layer-edits';
import {
  CHUNK_DIR,
  SETTINGS_PATH,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
  isLayerTexturePath,
  parcelOfChunkPath,
  quantizeParcels,
  sourcePath,
} from './codec';

export const GLTF = 'core::GltfContainer';
export const TRANSFORM = 'core::Transform';
export const LOCK = 'inspector::Lock';
export const GROUND = 'inspector::Ground';
export const TILE = 'inspector::Tile';

/** Guidelines' triangle budget per parcel, which the metrics panel also warns on. */
const TRIANGLES_PER_PARCEL_BUDGET = 10_000;
/** How long a stroke's preview stays after saving, while the viewport loads the new models. */
const PREVIEW_HANDOVER_MS = 700;
/** Longest brush step: a stall (a tab switch) must not dump seconds of brush at once. */
const MAX_STEP_SECONDS = 0.25;
const CURSOR_SEGMENTS = 48;
/** Shortest time between two model previews of a stroke, in a viewport that loads files. */
const MODEL_PREVIEW_INTERVAL_MS = 150;
const CURSOR_COLOR: [number, number, number] = [1, 0.85, 0.3];

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

export type TerrainBrushSettings = {
  kind: BrushKind;
  radius: number;
  strength: number;
  /** The layer the paint brush lays down, an index into `layers`. */
  layer: number;
};

/** A paint layer as the panel shows it. */
export type TerrainLayerView = { id: string; name: string; url: string };

export type TerrainState = {
  status: 'loading' | 'empty' | 'ready' | 'error';
  saving: boolean;
  error: string | null;
  brush: TerrainBrushSettings;
  layers: TerrainLayerView[];
  /** Most layers a terrain can have. */
  maxLayers: number;
  /** The scene's PNG and JPEG files a layer can take its texture from. */
  sceneImages: string[];
  edges: EdgeSettings;
  /** False when the viewport can't host the brush (the terrain can still be created and baked). */
  canSculpt: boolean;
  /** The scene has ground tiles a new terrain would replace. */
  hasGround: boolean;
  /** The scene's parcels no longer match the terrain's. */
  layoutChanged: boolean;
  parcels: number;
  triangles: number;
  triangleBudget: number;
  maxHeight: number;
};

export type TerrainAction =
  | { type: 'create'; replaceGround: boolean }
  | { type: 'remove' }
  | { type: 'sync' }
  | { type: 'setBrush'; brush: Partial<TerrainBrushSettings> }
  | { type: 'setEdges'; edges: EdgeSettings }
  | { type: 'fill'; height: number }
  | { type: 'reload' }
  | { type: 'listImages' }
  | { type: 'setLayerTexture'; index: number; image: LayerImage }
  | { type: 'renameLayer'; index: number; name: string }
  | { type: 'addLayer' }
  | { type: 'removeLayer'; index: number };

/** A new texture for a layer: one of the scene's images, or a file the creator picked. */
export type LayerImage = { path: string } | { name: string; bytes: Uint8Array };

const IMAGE_FILE = /\.(png|jpe?g)$/i;

/** Every chunk a terrain saves points its GltfContainer at one of its baked files. */
const chunkValue = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 3, // CL_POINTER | CL_PHYSICS
});

/** Orphaned chunk files are deleted once per editor load: by then no undo step can need them. */
let orphansSwept = false;

/**
 * The baked shade as preview vertex colours. The model multiplies it in linear space; the
 * preview's material works on display values, so it is encoded the same way to match.
 */
function previewShade(shade: Float32Array | undefined): Float32Array | undefined {
  if (!shade) return undefined;
  const colors = new Float32Array(shade.length * 4);
  shade.forEach((s, v) => {
    const display = (Math.round(s * 255) / 255) ** (1 / 2.2);
    colors.set([display, display, display, 1], v * 4);
  });
  return colors;
}

export async function startTerrainSession(
  ctx: ToolContext,
): Promise<ToolSession<TerrainState, TerrainAction>> {
  const listeners = new Set<(state: TerrainState) => void>();
  let state: TerrainState = {
    status: 'loading',
    saving: false,
    error: null,
    brush: { kind: 'raise', radius: 4, strength: 0.5, layer: 1 },
    layers: [],
    maxLayers: MAX_PAINT_LAYERS,
    sceneImages: [],
    edges: { lock: true, falloff: 2 },
    canSculpt: !!ctx.surface,
    hasGround: false,
    layoutChanged: false,
    parcels: 0,
    triangles: 0,
    triangleBudget: 0,
    maxHeight: 0,
  };
  const setState = (patch: Partial<TerrainState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };

  let settings: TerrainSettings = decodeSettings(null);
  let field: TerrainField | null = null;
  let root: Entity | null = null;
  /** Chunk entity and the src this session last saw or wrote, by parcel key. */
  let chunks = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
  /** Editor URL of each layer's texture, and textures the scene folder lacks. */
  let layerUrls: string[] = [];
  let missingTextures: PaintLayer[] = [];
  const blobUrls: string[] = [];
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();

  // Stroke state
  let stroking = false;
  let hit: { x: number; y: number; z: number } | null = null;
  let lastFrame = 0;
  let frame = 0;
  const strokeDirty = new Map<string, Coords>();
  const previewed = new Map<string, Coords>();
  const handovers = new Map<string, ReturnType<typeof setTimeout>>();

  // A viewport that can only draw model files (Bevy) previews a stroke with baked chunks
  // written outside the undo history, at most every MODEL_PREVIEW_INTERVAL_MS.
  const modelPreview = ctx.surface?.preview === 'model';
  /** Parcels changed since their last model preview. */
  const modelDirty = new Map<string, Coords>();
  /** Chunk entities drawn with a preview model, by parcel key. */
  const modelShown = new Map<string, Entity>();
  let modelPump: Promise<void> | null = null;
  /** Chunk files on disk or saved by this session: an undo step may point at any of them. */
  const keptFiles = new Set<string>();
  /** Chunk files written only for a preview, deleted once the stroke is saved. */
  const previewFiles = new Set<string>();

  const enqueue = (job: () => Promise<void>) => {
    const run = queue.then(async () => {
      if (disposed) return;
      // A failed load's message stays until the creator retries.
      setState(state.status === 'error' ? { saving: true } : { saving: true, error: null });
      try {
        await job();
      } catch (e) {
        setState({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        setState({ saving: false });
      }
    });
    queue = run;
    return run;
  };

  const readChunks = async () => {
    const found = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
    for (const { entity, value } of await ctx.scene.query<GltfValue>(GLTF)) {
      const parcel = parcelOfChunkPath(value.src);
      if (parcel) found.set(parcelKey(parcel), { entity, parcel, src: value.src });
    }
    return found;
  };

  const summarize = (layout: { parcels: Coords[] }) => {
    const sameParcels =
      chunks.size === layout.parcels.length && layout.parcels.every(p => chunks.has(parcelKey(p)));
    const perChunk = field ? triangleCount(buildChunkMesh(field, field.layout.parcels[0])) : 0;
    setState({
      layoutChanged: chunks.size > 0 && !sameParcels,
      parcels: layout.parcels.length,
      triangles: chunks.size * perChunk,
      triangleBudget: layout.parcels.length * TRIANGLES_PER_PARCEL_BUDGET,
      maxHeight: field?.maxHeight ?? 0,
    });
  };

  const loadField = async (layout: { base: Coords; parcels: Coords[] }) => {
    const next = new TerrainField(layout, settings.edges);
    const problems: string[] = [];
    await Promise.all(
      layout.parcels.map(async parcel => {
        const bytes = await ctx.files.read(sourcePath(parcel));
        if (!bytes) return;
        try {
          decodeParcelInto(next, parcel, bytes);
        } catch (e) {
          problems.push(`${parcelKey(parcel)}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    );
    return { field: next, problems };
  };

  const clearPreviews = () => {
    for (const timer of handovers.values()) clearTimeout(timer);
    handovers.clear();
    for (const key of previewed.keys()) ctx.surface?.setPreviewMesh(`terrain:${key}`, null);
    const hidden = [...previewed.keys()]
      .map(k => chunks.get(k)?.entity)
      .filter((e): e is Entity => e !== undefined);
    ctx.surface?.setEntitiesHidden(hidden, false);
    previewed.clear();
  };

  /** Load, and on failure leave the panel in its error state instead of loading forever. */
  const loadOrFail = async () => {
    try {
      await load();
    } catch (e) {
      field = null;
      setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  /** Where each layer's texture loads from: the scene's file, else the editor's copy. */
  const loadLayers = async () => {
    for (const url of blobUrls.splice(0)) URL.revokeObjectURL(url);
    const urls: string[] = [];
    const missing: PaintLayer[] = [];
    for (const layer of settings.layers) {
      const bytes = await ctx.files.read(layer.texture);
      const starter = STARTER_LAYERS.find(s => s.texture === layer.texture);
      if (bytes) {
        const type = layer.texture.endsWith('.png') ? 'image/png' : 'image/jpeg';
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
        blobUrls.push(url);
        urls.push(url);
      } else {
        if (starter) missing.push(layer);
        urls.push(starter?.url ?? '');
      }
    }
    layerUrls = urls;
    missingTextures = missing;
    setState({
      layers: settings.layers.map((layer, i) => ({ id: layer.id, name: layer.name, url: urls[i] })),
      brush: { ...state.brush, layer: Math.min(state.brush.layer, settings.layers.length - 1) },
    });
  };

  /** The starter textures the scene folder lacks, for the next commit to write. */
  const textureFiles = async (layers: PaintLayer[]) => {
    const files: Record<string, Uint8Array> = {};
    for (const layer of layers) {
      const starter = STARTER_LAYERS.find(s => s.texture === layer.texture);
      if (starter) files[layer.texture] = await starterTextureBytes(starter);
    }
    return files;
  };

  const load = async () => {
    clearPreviews();
    const layout = await ctx.scene.layout();
    settings = decodeSettings(await ctx.files.read(SETTINGS_PATH));
    await loadLayers();
    chunks = await readChunks();
    if (modelPreview) for (const path of await ctx.files.list(CHUNK_DIR)) keptFiles.add(path);
    const ground = await ctx.scene.query(GROUND);
    root = null;
    if (chunks.size === 0) {
      field = null;
      setState({ status: 'empty', edges: settings.edges, hasGround: ground.length > 0 });
      summarize(layout);
      return;
    }
    const first = chunks.values().next().value!;
    const transform = await ctx.scene.get<{ parent?: Entity }>(first.entity, TRANSFORM);
    root = transform?.parent ?? null;
    const loaded = await loadField(layout);
    field = loaded.field;
    clampPaint(field, settings.layers.length);
    setState({
      status: 'ready',
      edges: settings.edges,
      hasGround: ground.length > 0,
      error: loaded.problems.length
        ? `Some parcels could not be read: ${loaded.problems.join('; ')}`
        : null,
    });
    summarize(layout);
  };

  const sweepOrphans = async () => {
    if (orphansSwept) return;
    orphansSwept = true;
    const referenced = new Set((await ctx.scene.query<GltfValue>(GLTF)).map(e => e.value.src));
    const files = await ctx.files.list(CHUNK_DIR);
    const orphans = files.filter(path => parcelOfChunkPath(path) && !referenced.has(path));
    await ctx.files.removeUntracked(orphans);
  };

  /** Files and edits that save the given parcels' current heights and paint. */
  const saveParcels = async (parcels: Coords[]) => {
    if (!field) return { files: {}, ecs: [] as EcsEdit[] };
    const files: Record<string, Uint8Array> = await textureFiles(missingTextures);
    missingTextures = [];
    const ecs: EcsEdit[] = [];
    quantizeParcels(field, parcels);
    for (const parcel of parcels) {
      const chunk = chunks.get(parcelKey(parcel));
      if (!chunk) continue;
      const baked = bakeChunk(field, parcel, settings);
      files[sourcePath(parcel)] = encodeParcel(field, parcel);
      files[baked.path] = baked.bytes;
      keptFiles.add(baked.path);
      if (baked.path !== chunk.src) {
        ecs.push({
          op: 'put',
          entity: chunk.entity,
          component: GLTF,
          value: chunkValue(baked.path),
        });
        // Recorded before the commit lands, so the change it causes isn't taken for an outside edit.
        chunk.src = baked.path;
      }
    }
    return { files, ecs };
  };

  const handOver = (parcels: Coords[]) => {
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const previous = handovers.get(key);
      if (previous) clearTimeout(previous);
      handovers.set(
        key,
        setTimeout(() => {
          handovers.delete(key);
          if (strokeDirty.has(key)) return; // a new stroke is drawing it again
          ctx.surface?.setPreviewMesh(`terrain:${key}`, null);
          const entity = chunks.get(key)?.entity;
          if (entity !== undefined) ctx.surface?.setEntitiesHidden([entity], false);
          previewed.delete(key);
        }, PREVIEW_HANDOVER_MS),
      );
    }
  };

  const drawPreview = (parcels: Iterable<Coords>) => {
    if (!field || !ctx.surface) return;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const mesh = buildChunkMesh(field, parcel, 1, VISIBLE_LIFT);
      const origin = chunkOrigin(field, parcel);
      for (let v = 0; v < mesh.positions.length; v += 3) {
        mesh.positions[v] += origin.x;
        mesh.positions[v + 2] += origin.z;
      }
      const parts = splitByPaint(field, parcel, mesh, settings.layers.length).map(part => ({
        indices: part.indices,
        texture: layerUrls[part.layer] || undefined,
      }));
      ctx.surface.setPreviewMesh(`terrain:${key}`, {
        ...mesh,
        color: [1, 1, 1, 1],
        colors: previewShade(mesh.shade),
        uvs: chunkUvs(),
        parts,
      });
      if (!previewed.has(key)) {
        previewed.set(key, parcel);
        const entity = chunks.get(key)?.entity;
        if (entity !== undefined) ctx.surface.setEntitiesHidden([entity], true);
      }
    }
  };

  /** Bake as a save would (heights rounded to 1 cm), so a stroke's last preview is the saved file. */
  const bakePreview = (parcel: Coords) => {
    const exact = field!.heights.slice();
    quantizeParcels(field!, field!.layout.parcels);
    try {
      return bakeChunk(field!, parcel, settings);
    } finally {
      field!.heights.set(exact);
    }
  };

  const pumpModelPreview = async () => {
    while (modelDirty.size > 0 && field && ctx.surface?.setPreviewModel && !disposed) {
      const started = performance.now();
      const shown: Array<{ key: string; entity: Entity; path: string }> = [];
      const files: Record<string, Uint8Array> = {};
      for (const [key, parcel] of modelDirty) {
        const chunk = chunks.get(key);
        if (!chunk) continue;
        const baked = bakePreview(parcel);
        if (!keptFiles.has(baked.path)) {
          files[baked.path] = baked.bytes;
          previewFiles.add(baked.path);
        }
        shown.push({ key, entity: chunk.entity, path: baked.path });
      }
      modelDirty.clear();
      await ctx.files.writeUntracked(files);
      if (disposed) return;
      for (const { key, entity, path } of shown) {
        ctx.surface.setPreviewModel(entity, path);
        modelShown.set(key, entity);
      }
      const wait = MODEL_PREVIEW_INTERVAL_MS - (performance.now() - started);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    }
  };

  const queueModelPreview = (parcels: Iterable<Coords>) => {
    for (const parcel of parcels) modelDirty.set(parcelKey(parcel), parcel);
    modelPump ??= pumpModelPreview()
      .catch(e => setState({ error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        modelPump = null;
      });
  };

  /** After a save: draw the saved models again and delete the preview files nothing uses. */
  const endModelPreview = async () => {
    modelDirty.clear();
    await modelPump;
    for (const entity of modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
    modelShown.clear();
    const stale = [...previewFiles].filter(path => !keptFiles.has(path));
    previewFiles.clear();
    if (stale.length > 0) await ctx.files.removeUntracked(stale);
  };

  const drawCursor = () => {
    if (!ctx.surface) return;
    if (!field || !hit || state.status !== 'ready') {
      ctx.surface.setOverlay('terrain:cursor', null);
      return;
    }
    const points = [];
    for (let i = 0; i <= CURSOR_SEGMENTS; i++) {
      const angle = (i / CURSOR_SEGMENTS) * Math.PI * 2;
      const x = hit.x + Math.cos(angle) * state.brush.radius;
      const z = hit.z + Math.sin(angle) * state.brush.radius;
      points.push({ x, y: field.sample(x, z) + 0.05, z });
    }
    ctx.surface.setOverlay('terrain:cursor', [{ kind: 'polyline', points, color: CURSOR_COLOR }]);
  };

  const step = () => {
    if (!stroking || disposed) return;
    // The frame's own timestamp can precede the press, so time steps on one clock.
    const now = performance.now();
    const dt = Math.min(MAX_STEP_SECONDS, Math.max(0, now - lastFrame) / 1000);
    lastFrame = now;
    if (field && hit) {
      const { layer, ...sculpt } = state.brush;
      const brush: Brush = { ...sculpt, target: flattenTarget };
      const changed =
        brush.kind === 'paint'
          ? applyPaint(field, hit, brush.radius, layer)
          : applyBrush(field, brush, hit, dt);
      for (const parcel of changed) strokeDirty.set(parcelKey(parcel), parcel);
      if (modelPreview) queueModelPreview(changed);
      else drawPreview(changed);
      hit = { ...hit, y: field.sample(hit.x, hit.z) };
      drawCursor();
    }
    frame = requestAnimationFrame(step);
  };

  let flattenTarget: number | undefined;

  const endStroke = () => {
    if (!stroking) return;
    stroking = false;
    cancelAnimationFrame(frame);
    const parcels = [...strokeDirty.values()];
    strokeDirty.clear();
    if (parcels.length === 0) return;
    void enqueue(async () => {
      const commit = await saveParcels(parcels);
      if (modelPreview) modelDirty.clear();
      await ctx.commit(commit);
      if (modelPreview) await endModelPreview();
      else handOver(parcels);
    });
  };

  const onPointer = (event: ToolPointerEvent) => {
    if (!field || state.status !== 'ready') return;
    const point = raycastTerrain(field, event.ray);
    if (event.phase === 'leave') {
      hit = null;
      endStroke();
      drawCursor();
      return;
    }
    hit = point;
    drawCursor();
    if (event.phase === 'down' && event.button === 0 && point) {
      stroking = true;
      flattenTarget = point.y;
      lastFrame = performance.now();
      frame = requestAnimationFrame(step);
    } else if (event.phase === 'up' && event.button === 0) {
      endStroke();
    }
  };

  const unsubscribePointer = ctx.surface?.onPointer(onPointer);
  ctx.surface?.capturePointer(true);

  const unsubscribeScene = ctx.scene.onChange([GLTF], () => {
    if (stroking || disposed) return;
    void (async () => {
      const current = await readChunks();
      const unchanged =
        current.size === chunks.size &&
        [...current].every(([key, chunk]) => chunks.get(key)?.src === chunk.src);
      if (!unchanged) await enqueue(loadOrFail); // undo, redo, or an edit from elsewhere
    })();
  });

  const actions = {
    async create(replaceGround: boolean) {
      const layout = await ctx.scene.layout();
      field = new TerrainField(layout, settings.edges);
      const ecs: EcsEdit[] = [];
      if (replaceGround) {
        for (const { entity } of await ctx.scene.query(GROUND))
          ecs.push({ op: 'removeEntity', entity });
      }
      ecs.push({
        op: 'createEntity',
        ref: 'root',
        name: 'Terrain',
        components: { [LOCK]: { value: true } },
      });
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(settings),
        ...(await textureFiles(settings.layers)),
      };
      for (const parcel of layout.parcels) {
        const baked = bakeChunk(field, parcel, settings);
        const origin = chunkOrigin(field, parcel);
        files[sourcePath(parcel)] = encodeParcel(field, parcel);
        files[baked.path] = baked.bytes;
        ecs.push({
          op: 'createEntity',
          ref: `chunk:${parcelKey(parcel)}`,
          name: `Terrain ${parcel.x},${parcel.y}`,
          parent: { ref: 'root' },
          components: {
            [TRANSFORM]: {
              position: { x: origin.x, y: 0, z: origin.z },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
            [GLTF]: chunkValue(baked.path),
            [LOCK]: { value: true },
          },
        });
      }
      await ctx.commit({ files, ecs });
      await load();
    },
    async remove() {
      if (root === null) return;
      await ctx.commit({ ecs: [{ op: 'removeEntity', entity: root }] });
      await load();
    },
    async sync() {
      if (!field || root === null) return;
      const layout = await ctx.scene.layout();
      const loaded = await loadField(layout);
      // Heights of parcels still in the scene come from memory, newer than their files.
      for (const parcel of layout.parcels) {
        if (!field.isOwned(parcel)) continue;
        const from = field.parcelOrigin(parcel);
        const to = loaded.field.parcelOrigin(parcel);
        for (let j = 0; j <= CELLS_PER_PARCEL; j++) {
          for (let i = 0; i <= CELLS_PER_PARCEL; i++) {
            loaded.field.heights[loaded.field.index(to.col + i, to.row + j)] = field.heightAt(
              from.col + i,
              from.row + j,
            );
          }
        }
      }
      const next = loaded.field;
      quantizeParcels(next, layout.parcels);
      const ecs: EcsEdit[] = [];
      const files: Record<string, Uint8Array> = await textureFiles(missingTextures);
      const wanted = new Set(layout.parcels.map(parcelKey));
      for (const [key, chunk] of chunks) {
        if (!wanted.has(key)) ecs.push({ op: 'removeEntity', entity: chunk.entity });
      }
      for (const parcel of layout.parcels) {
        const key = parcelKey(parcel);
        const baked = bakeChunk(next, parcel, settings);
        files[sourcePath(parcel)] = encodeParcel(next, parcel);
        files[baked.path] = baked.bytes;
        const existing = chunks.get(key);
        if (existing) {
          ecs.push({
            op: 'put',
            entity: existing.entity,
            component: GLTF,
            value: chunkValue(baked.path),
          });
        } else {
          const origin = chunkOrigin(next, parcel);
          ecs.push({
            op: 'createEntity',
            ref: `chunk:${key}`,
            name: `Terrain ${parcel.x},${parcel.y}`,
            parent: root,
            components: {
              [TRANSFORM]: {
                position: { x: origin.x, y: 0, z: origin.z },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
              },
              [GLTF]: chunkValue(baked.path),
              [LOCK]: { value: true },
            },
          });
        }
      }
      await ctx.commit({ files, ecs });
      await load();
    },
    async setEdges(edges: EdgeSettings) {
      settings = { ...settings, edges };
      field?.setEdges(edges);
      setState({ edges });
      await ctx.commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
    },
    async listImages() {
      const paths = await ctx.files.list('assets');
      setState({ sceneImages: paths.filter(p => IMAGE_FILE.test(p)).sort() });
    },
    async setLayerTexture(index: number, image: LayerImage) {
      const layer = settings.layers[index];
      if (!field || !layer) return;
      const name = 'path' in image ? image.path.split('/').pop()! : image.name;
      const bytes = 'path' in image ? await ctx.files.read(image.path) : image.bytes;
      if (!bytes) throw new Error(`${name} could not be read.`);
      const problem = textureProblem(name, bytes);
      if (problem) throw new Error(problem);
      // A texture already in the layer folder is used as it is; any other image is copied in.
      const inPlace = 'path' in image && isLayerTexturePath(image.path);
      const texture = inPlace
        ? image.path
        : layerTexturePath(layer.id, bytes, readImageInfo(bytes)!);
      if (texture === layer.texture) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, texture } : l)),
      };
      const saved = await saveParcels(parcelsUsingLayer(field, index));
      await ctx.commit({
        files: {
          ...saved.files,
          ...(inPlace ? {} : { [texture]: bytes }),
          [SETTINGS_PATH]: encodeSettings(settings),
        },
        ecs: saved.ecs,
      });
      await loadLayers();
    },
    async renameLayer(index: number, name: string) {
      const clean = cleanLayerName(name);
      const layer = settings.layers[index];
      if (!layer || clean === null || clean === layer.name) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, name: clean } : l)),
      };
      await ctx.commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      await loadLayers();
    },
    async addLayer() {
      if (!canAddLayer(settings.layers)) return;
      // A starter texture no layer shows yet, for the creator to replace.
      const starter =
        STARTER_LAYERS.find(s => !settings.layers.some(l => l.texture === s.texture)) ??
        STARTER_LAYERS[0];
      const added: PaintLayer = {
        id: newLayerId(settings.layers),
        name: `Layer ${settings.layers.length + 1}`,
        texture: starter.texture,
      };
      settings = { ...settings, layers: [...settings.layers, added] };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      if (!(await ctx.files.read(starter.texture))) {
        files[starter.texture] = await starterTextureBytes(starter);
      }
      await ctx.commit({ files });
      await loadLayers();
      setState({ brush: { ...state.brush, layer: settings.layers.length - 1 } });
    },
    async removeLayer(index: number) {
      if (!field || !settings.layers[index] || !canRemoveLayer(settings.layers)) return;
      settings = { ...settings, layers: settings.layers.filter((_, i) => i !== index) };
      const saved = await saveParcels(removePaintLayer(field, index));
      await ctx.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
      const layer = state.brush.layer;
      await loadLayers();
      setState({
        brush: {
          ...state.brush,
          layer: layer > index ? layer - 1 : Math.min(layer, settings.layers.length - 1),
        },
      });
    },
    async fill(height: number) {
      if (!field) return;
      const parcels = fillHeight(field, height).filter(p => chunks.has(parcelKey(p)));
      if (!modelPreview) drawPreview(parcels);
      await ctx.commit(await saveParcels(parcels));
      if (!modelPreview) handOver(parcels);
    },
  };

  /**
   * A layer edit changes the settings and paint in memory before it saves them; if it
   * fails, read them back from the scene and keep the error for the panel.
   */
  const layerEdit = (edit: () => Promise<void>) => async () => {
    try {
      await edit();
    } catch (e) {
      await loadOrFail();
      throw e;
    }
  };

  const session: ToolSession<TerrainState, TerrainAction> = {
    getState: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async perform(action) {
      switch (action.type) {
        case 'setBrush':
          setState({ brush: { ...state.brush, ...action.brush } });
          drawCursor();
          return;
        case 'create':
          return enqueue(() => actions.create(action.replaceGround));
        case 'remove':
          return enqueue(actions.remove);
        case 'sync':
          return enqueue(actions.sync);
        case 'setEdges':
          return enqueue(() => actions.setEdges(action.edges));
        case 'fill':
          return enqueue(() => actions.fill(action.height));
        case 'reload':
          setState({ status: 'loading', error: null });
          return enqueue(loadOrFail);
        case 'listImages':
          return enqueue(actions.listImages);
        case 'setLayerTexture':
          return enqueue(layerEdit(() => actions.setLayerTexture(action.index, action.image)));
        case 'renameLayer':
          return enqueue(layerEdit(() => actions.renameLayer(action.index, action.name)));
        case 'addLayer':
          return enqueue(layerEdit(actions.addLayer));
        case 'removeLayer':
          return enqueue(layerEdit(() => actions.removeLayer(action.index)));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stroking = false;
      cancelAnimationFrame(frame);
      unsubscribePointer?.();
      unsubscribeScene();
      ctx.surface?.capturePointer(false);
      ctx.surface?.setOverlay('terrain:cursor', null);
      clearPreviews();
      for (const entity of modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
      modelShown.clear();
      for (const url of blobUrls.splice(0)) URL.revokeObjectURL(url);
      listeners.clear();
    },
  };

  await enqueue(loadOrFail);
  void enqueue(sweepOrphans);
  return session;
}
