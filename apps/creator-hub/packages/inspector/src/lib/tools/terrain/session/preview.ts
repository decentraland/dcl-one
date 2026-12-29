import type { Entity } from '@dcl/ecs';
import type { Coords } from '../field';
import { parcelKey } from '../field';
import { perfMeasure, perfNow } from '../perf';
import { chunkOrigin } from '../mesh';
import { bakeChunk, bakeField, chunkPreviewMesh } from '../bake';
import type { PreviewChunk } from '../engine';
import { analysisMesh, isAnalysisOn } from '../analysis';
import type { GlbNode } from '../glb';
import { quantizeParcels } from '../codec';
import { MODEL_PREVIEW_INTERVAL_MS, inScene } from './state';
import type { Shared } from './shared';

/** The terrain session's live previews while a stroke is under way, and the analysis view. */
export function installPreview(shared: Shared): void {
  const { ctx } = shared;

  let modelPump: Promise<void> | null = null;

  const clearPreviews = () => {
    previewEpoch++;
    previewWanted.clear();
    for (const handover of shared.handovers.values()) handover.cancelled = true;
    shared.handovers.clear();
    for (const key of shared.previewed.keys()) removePreview(key);
    const hidden = [...shared.previewed.keys()]
      .map(k => shared.chunks.get(k)?.entity)
      .filter((e): e is Entity => e !== undefined);
    ctx.surface?.setEntitiesHidden(hidden, false);
    shared.previewed.clear();
    for (const key of [...shared.liveScatter.keys()]) shared.dropLiveScatter(key);
  };

  const removePreview = (key: string) => ctx.surface?.setPreviewMesh(`terrain:${key}`, null);

  /** Parcels a preview should draw again; a newer epoch drops replies to older requests. */
  const previewWanted = new Map<string, Coords>();

  let previewBusy = false;

  let previewEpoch = 0;

  /**
   * Draw parcels as their bake would: the ground, its triangles split by layer. The engine
   * builds the geometry; one request is out at a time, and parcels changed meanwhile go in
   * the next, so a stroke previews as fast as the engine keeps up.
   */
  const drawPreview = (parcels: Iterable<Coords>) => {
    if (!shared.field || !ctx.surface) return;
    const list = [...parcels];
    if (list.length === 0) return;
    shared.touch(list);
    for (const parcel of list) previewWanted.set(parcelKey(parcel), parcel);
    void pumpPreview();
  };

  const pumpPreview = async () => {
    if (previewBusy) return;
    previewBusy = true;
    try {
      while (previewWanted.size > 0 && shared.field && ctx.surface && !shared.disposed) {
        const list = [...previewWanted.values()];
        previewWanted.clear();
        const epoch = previewEpoch;
        const started = perfNow();
        const drawn = await shared.ask({ kind: 'preview', parcels: list });
        if (shared.disposed || epoch !== previewEpoch || shared.modelPreview()) continue;
        showPreview(drawn);
        drawAnalysis(list);
        perfMeasure('preview', started);
      }
    } catch (e) {
      shared.setState({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      previewBusy = false;
    }
  };

  const showPreview = (drawn: PreviewChunk[]) => {
    if (!shared.field || !ctx.surface) return;
    for (const { parcel, ground, parts, triangles } of drawn) {
      const key = parcelKey(parcel);
      shared.chunkTriangles.set(key, triangles);
      ctx.surface.setPreviewMesh(
        `terrain:${key}`,
        chunkPreviewMesh(
          ground,
          parts,
          shared.settings,
          chunkOrigin(shared.field, parcel),
          shared.layerUrls,
        ),
      );
      if (!shared.previewed.has(key)) {
        shared.previewed.set(key, parcel);
        const entity = shared.chunks.get(key)?.entity;
        if (entity !== undefined) ctx.surface.setEntitiesHidden([entity], true);
      }
    }
    shared.showCountsSoon();
  };

  /** Parcels with an analysis mesh drawn (Babylon), by key. */
  shared.analysisShown = new Set<string>();

  /** Draw the analysis view over parcels as a preview mesh, or remove it when it is off. */
  const drawAnalysis = (parcels: Coords[]) => {
    if (!ctx.surface || !shared.field || shared.modelPreview()) return;
    const on = isAnalysisOn(shared.state.analysis);
    if (!on && shared.analysisShown.size === 0) return;
    const baked = on ? shared.bakedNow() : shared.field;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const mesh =
        on && shared.chunks.has(key) ? analysisMesh(baked, parcel, shared.state.analysis) : null;
      if (!mesh) {
        if (shared.analysisShown.delete(key))
          ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, null);
        continue;
      }
      ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, {
        ...mesh,
        positions: inScene(mesh, chunkOrigin(baked, parcel)),
        color: [1, 1, 1, 1],
        shading: 'flat',
      });
      shared.analysisShown.add(key);
    }
  };

  /** Show the analysis view as it is set now over every parcel, in either viewport. */
  const showAnalysis = () => {
    if (!shared.field || !ctx.surface) return;
    const parcels = [...shared.chunks.values()]
      .map(c => c.parcel)
      .filter(p => shared.field!.isOwned(p));
    if (shared.modelPreview()) {
      if (isAnalysisOn(shared.state.analysis)) queueModelPreview(parcels);
      else if (shared.modelShown.size > 0 && !shared.stroking) void endModelPreview();
      return;
    }
    for (const key of [...shared.analysisShown]) {
      if (!shared.chunks.has(key)) {
        shared.analysisShown.delete(key);
        ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, null);
      }
    }
    drawAnalysis(parcels);
  };

  /** Bake as a save would (heights rounded to 1 cm), so a stroke's last preview is the saved file. */
  const bakePreviews = (parcels: Coords[]) => {
    const exact = shared.field!.heights.slice();
    quantizeParcels(shared.field!, shared.field!.layout.parcels);
    try {
      const baked = bakeField(shared.field!, shared.settings);
      return parcels.map(parcel => {
        // The analysis view rides in the preview model: Bevy draws no loose meshes.
        const mesh = isAnalysisOn(shared.state.analysis)
          ? analysisMesh(baked, parcel, shared.state.analysis)
          : null;
        const extra: GlbNode[] = mesh
          ? [
              {
                name: 'analysis',
                mesh,
                material: { name: 'analysis', baseColor: [1, 1, 1, 1], roughness: 1, metallic: 0 },
              },
            ]
          : [];
        return bakeChunk(shared.field!, parcel, shared.settings, baked, extra);
      });
    } finally {
      shared.field!.heights.set(exact);
    }
  };

  const pumpModelPreview = async () => {
    while (
      shared.modelDirty.size > 0 &&
      shared.field &&
      ctx.surface?.setPreviewModel &&
      !shared.disposed
    ) {
      const started = performance.now();
      const shown: Array<{ key: string; entity: Entity; path: string }> = [];
      // The bakes name textures the next save writes; the viewport needs them now.
      const files: Record<string, Uint8Array> = { ...shared.pendingTextures };
      const dirty = [...shared.modelDirty].filter(([key]) => shared.chunks.has(key));
      const bakes = bakePreviews(dirty.map(([, parcel]) => parcel));
      for (const [k, [key]] of dirty.entries()) {
        const chunk = shared.chunks.get(key)!;
        const baked = bakes[k];
        shared.chunkTriangles.set(key, baked.triangles);
        shared.setState({ triangles: shared.totalTriangles() });
        if (!shared.keptFiles.has(baked.path)) {
          files[baked.path] = baked.bytes;
          shared.previewFiles.add(baked.path);
        }
        shown.push({ key, entity: chunk.entity, path: baked.path });
      }
      shared.modelDirty.clear();
      await ctx.files.writeUntracked(files);
      if (shared.disposed) return;
      for (const { key, entity, path } of shown) {
        ctx.surface.setPreviewModel(entity, path);
        shared.modelShown.set(key, entity);
      }
      perfMeasure('preview', started);
      const wait = MODEL_PREVIEW_INTERVAL_MS - (performance.now() - started);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    }
  };

  const queueModelPreview = (parcels: Iterable<Coords>) => {
    for (const parcel of parcels) shared.modelDirty.set(parcelKey(parcel), parcel);
    modelPump ??= pumpModelPreview()
      .catch(e => shared.setState({ error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        modelPump = null;
      });
  };

  /**
   * Ask the viewport to tell when each parcel shows its saved model: one that could not load
   * (its file read while still being written) is loaded again, instead of leaving the parcel
   * empty until the scene reloads.
   */
  const watchSavedModels = (keys: Iterable<string>) => {
    if (!ctx.surface?.whenModelShown) return;
    for (const key of keys) {
      // One showing a preview model is watched once the preview ends.
      if (shared.modelShown.has(key)) continue;
      const chunk = shared.chunks.get(key);
      if (chunk) void ctx.surface.whenModelShown(chunk.entity, chunk.src).catch(() => undefined);
    }
  };

  /** Draw the saved models again on the parcels showing a preview model, except on `kept`. */
  const dropModelPreviews = (kept: ReadonlyMap<string, Coords>) => {
    shared.modelDirty.clear();
    const dropped = [...shared.modelShown].filter(([key]) => !kept.has(key));
    for (const [key, entity] of dropped) {
      ctx.surface?.setPreviewModel?.(entity, null);
      shared.modelShown.delete(key);
    }
    watchSavedModels(dropped.map(([key]) => key));
  };

  /** After a save: draw the saved models again and delete the preview files nothing uses. */
  const endModelPreview = async () => {
    shared.modelDirty.clear();
    await modelPump;
    for (const entity of shared.modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
    const shown = [...shared.modelShown.keys()];
    shared.modelShown.clear();
    watchSavedModels(shown);
    const stale = [...shared.previewFiles].filter(path => !shared.keptFiles.has(path));
    shared.previewFiles.clear();
    if (stale.length > 0) await ctx.files.removeUntracked(stale);
    // The saved models carry no analysis view: draw it again over them.
    if (isAnalysisOn(shared.state.analysis) && !shared.closing) showAnalysis();
  };

  Object.assign(shared, {
    clearPreviews,
    removePreview,
    drawPreview,
    showAnalysis,
    queueModelPreview,
    dropModelPreviews,
    endModelPreview,
    watchSavedModels,
  } satisfies Partial<Shared>);
}
