import type { Entity } from '@dcl/ecs';

import type { ToolPointerEvent } from '../../renderer/types';
import type { EcsEdit, ToolContext, ToolSession } from '../types';
import type { Coords, EdgeSettings } from './field';
import { CELLS_PER_PARCEL, TerrainField, parcelKey } from './field';
import type { Brush, BrushKind } from './brush';
import { applyBrush, fillHeight } from './brush';
import { raycastTerrain } from './ray';
import { buildChunkMesh, chunkOrigin, triangleCount } from './mesh';
import { bakeChunk } from './bake';
import type { TerrainSettings } from './codec';
import {
  CHUNK_DIR,
  SETTINGS_PATH,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
  parcelOfChunkPath,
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
const CURSOR_COLOR: [number, number, number] = [1, 0.85, 0.3];

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

export type TerrainBrushSettings = { kind: BrushKind; radius: number; strength: number };

export type TerrainState = {
  status: 'loading' | 'empty' | 'ready' | 'error';
  saving: boolean;
  error: string | null;
  brush: TerrainBrushSettings;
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
  | { type: 'fill'; height: number };

/** Every chunk a terrain saves points its GltfContainer at one of its baked files. */
const chunkValue = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 3, // CL_POINTER | CL_PHYSICS
});

/** Orphaned chunk files are deleted once per editor load: by then no undo step can need them. */
let orphansSwept = false;

export async function startTerrainSession(
  ctx: ToolContext,
): Promise<ToolSession<TerrainState, TerrainAction>> {
  const listeners = new Set<(state: TerrainState) => void>();
  let state: TerrainState = {
    status: 'loading',
    saving: false,
    error: null,
    brush: { kind: 'raise', radius: 4, strength: 0.5 },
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

  const enqueue = (job: () => Promise<void>) => {
    const run = queue.then(async () => {
      if (disposed) return;
      setState({ saving: true, error: null });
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

  const load = async () => {
    clearPreviews();
    const layout = await ctx.scene.layout();
    settings = decodeSettings(await ctx.files.read(SETTINGS_PATH));
    chunks = await readChunks();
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

  /** Files and edits that save the given parcels' current heights. */
  const saveParcels = (parcels: Coords[]) => {
    if (!field) return { files: {}, ecs: [] as EcsEdit[] };
    const files: Record<string, Uint8Array> = {};
    const ecs: EcsEdit[] = [];
    for (const parcel of parcels) {
      const chunk = chunks.get(parcelKey(parcel));
      if (!chunk) continue;
      const baked = bakeChunk(field, parcel, settings);
      files[sourcePath(parcel)] = encodeParcel(field, parcel);
      files[baked.path] = baked.bytes;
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
      const mesh = buildChunkMesh(field, parcel);
      const origin = chunkOrigin(field, parcel);
      for (let v = 0; v < mesh.positions.length; v += 3) {
        mesh.positions[v] += origin.x;
        mesh.positions[v + 2] += origin.z;
      }
      ctx.surface.setPreviewMesh(`terrain:${key}`, { ...mesh, color: settings.color });
      if (!previewed.has(key)) {
        previewed.set(key, parcel);
        const entity = chunks.get(key)?.entity;
        if (entity !== undefined) ctx.surface.setEntitiesHidden([entity], true);
      }
    }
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
      const brush: Brush = { ...state.brush, target: flattenTarget };
      const changed = applyBrush(field, brush, hit, dt);
      for (const parcel of changed) strokeDirty.set(parcelKey(parcel), parcel);
      drawPreview(changed);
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
      const commit = saveParcels(parcels);
      await ctx.commit(commit);
      handOver(parcels);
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
      if (!unchanged) await enqueue(load); // undo, redo, or an edit from elsewhere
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
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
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
      const ecs: EcsEdit[] = [];
      const files: Record<string, Uint8Array> = {};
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
    async fill(height: number) {
      if (!field) return;
      const parcels = fillHeight(field, height).filter(p => chunks.has(parcelKey(p)));
      drawPreview(parcels);
      await ctx.commit(saveParcels(parcels));
      handOver(parcels);
    },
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
      listeners.clear();
    },
  };

  await enqueue(load);
  void enqueue(sweepOrphans);
  return session;
}
