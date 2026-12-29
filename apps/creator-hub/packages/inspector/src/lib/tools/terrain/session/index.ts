import type { ToolContext, ToolSession } from '../../types';
import { perfMeasure, perfNow } from '../perf';
import { SETTINGS_PATH } from '../codec';
import type { TerrainState, TerrainAction } from './state';
import { GLTF, textOf, PASSIVE_ACTIONS } from './state';
import type { Shared } from './shared';
import { installCore } from './core';
import { installLoad } from './load';
import { installPreview } from './preview';
import { installScatter } from './scatter';
import { installSave } from './save';
import { installEdits } from './edits';
import { installCursor } from './cursor';
import { installStroke } from './stroke';
import { installInput } from './input';
import { installActions } from './actions';

export type {
  TerrainMode,
  SculptKind,
  PaintMode,
  ScatterMode,
  AxisLock,
  MaskTab,
  TerrainBrushSettings,
  TerrainLayerView,
  TerrainStampView,
  LayerPatch,
  TerrainScatterView,
  TerrainWaterView,
  TerrainState,
  TerrainAction,
  LayerImage,
  LayerTexture,
} from './state';
export {
  GLTF,
  TRANSFORM,
  LOCK,
  GROUND,
  TILE,
  SCENE,
  MESH_RENDERER,
  MATERIAL,
  TWEEN,
  SCULPT_KINDS,
  NEW_SCATTER_MODEL,
  AUTO_LAYER,
  MAX_STAMP_HEIGHT,
  MIN_BRUSH_RADIUS,
  MAX_BRUSH_RADIUS,
  MIN_BRUSH_STRENGTH,
  MAX_SCATTER_MODELS,
} from './state';

export async function startTerrainSession(
  ctx: ToolContext,
): Promise<ToolSession<TerrainState, TerrainAction>> {
  const openedAt = perfNow();
  const shared = { ctx } as Shared;
  installCore(shared);
  installLoad(shared);
  installPreview(shared);
  installScatter(shared);
  installSave(shared);
  installEdits(shared);
  installCursor(shared);
  installStroke(shared);
  installInput(shared);
  installActions(shared);

  const unsubscribePointer = ctx.surface?.onPointer(shared.onPointer);

  const unsubscribeKeys = ctx.surface?.onKey?.(shared.onKey);

  ctx.surface?.capturePointer(true);

  // An undo or redo that changed no model reaches no component: read terrain.json again.
  // A stroke under way saves over it anyway, and the next undo or redo looks again.
  const unsubscribeHistory = ctx.scene.onHistory(() => {
    if (shared.disposed || shared.stroking) return;
    void shared.enqueue(async () => {
      if (shared.disposed || shared.stroking || shared.settingsText === null) return;
      if (textOf(await ctx.files.read(SETTINGS_PATH)) !== shared.settingsText)
        await shared.loadOrFail();
    });
  });

  const unsubscribeScene = ctx.scene.onChange([GLTF], () => {
    if (shared.stroking || shared.disposed) return;
    void (async () => {
      const current = shared.bakedSignature(await shared.readBaked());
      const unchanged =
        current ===
        shared.bakedSignature({
          ground: shared.chunks,
          scatter: shared.scatterEntities,
          water: shared.waterEntities,
          grass: shared.grassEntities,
        });
      if (!unchanged) await shared.enqueue(shared.loadOrFail); // undo, redo, or an edit from elsewhere
    })().catch(e => shared.setState({ error: e instanceof Error ? e.message : String(e) }));
  });

  shared.session = {
    getState: () => shared.state,
    onStateChange(cb) {
      shared.listeners.add(cb);
      return () => shared.listeners.delete(cb);
    },
    async perform(action) {
      // A hint answers the action before; the creator's next one makes it stale. An action
      // that has something to say sets its own hint after this.
      if (shared.state.hint && !PASSIVE_ACTIONS.has(action.type)) shared.setState({ hint: null });
      switch (action.type) {
        case 'setBrush':
          shared.setState({
            brush: { ...shared.state.brush, ...action.brush },
            rampStart: action.brush.kind ? null : shared.state.rampStart,
          });
          if (action.brush.model !== undefined || action.brush.mix !== undefined)
            shared.warmBrush();
          shared.drawCursor();
          return;
        case 'create':
          return shared.enqueue(() => shared.actions.create(action.replaceGround, action.preset));
        case 'setMode':
          return shared.actions.setMode(action.mode);
        case 'setFlattenHeight':
          shared.setState({ flattenHeight: action.height });
          shared.drawCursor();
          return;
        case 'cancel':
          shared.setState({ rampStart: null, hint: null });
          shared.drawCursor();
          return shared.actions.cancelGenerate();
        case 'previewGenerate':
          return shared.enqueue(() => shared.actions.previewGenerate(action.recipe));
        case 'applyGenerate':
          return shared.enqueue(shared.layerEdit(shared.actions.applyGenerate));
        case 'cancelGenerate':
          return shared.enqueue(shared.actions.cancelGenerate);
        case 'raiseBase':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.raiseBase(action.amount, action.moveItems)),
          );
        case 'setCellSize':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setCellSize(action.cellSize)),
          );
        case 'setWater':
          return shared.enqueue(
            shared.layerEdit(() =>
              shared.actions.setWater(action.id, action.level, action.style, action.depth),
            ),
          );
        case 'removeWater':
          return shared.enqueue(shared.layerEdit(() => shared.actions.removeWater(action.id)));
        case 'listModels':
          return shared.enqueue(shared.actions.listModels);
        case 'addScatterModel':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.addScatterModel(action.source)),
          );
        case 'prepareBiome':
          return shared.enqueue(shared.layerEdit(() => shared.actions.prepareBiome(action.biome)));
        case 'setScatterModel':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setScatterModel(action.index, action.patch)),
          );
        case 'removeScatterModel':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.removeScatterModel(action.index)),
          );
        case 'remove':
          return shared.enqueue(shared.actions.remove);
        case 'sync':
          return shared.enqueue(() => shared.actions.sync());
        case 'setEdges':
          return shared.enqueue(() => shared.actions.setEdges(action.edges));
        case 'fill':
          return shared.enqueue(() => shared.actions.fill(action.height));
        case 'reload':
          shared.setState({ status: 'loading', error: null });
          return shared.enqueue(shared.loadOrFail);
        case 'listImages':
          return shared.enqueue(shared.actions.listImages);
        case 'setLayerTexture':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setLayerTexture(action.index, action.image)),
          );
        case 'renameLayer':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.renameLayer(action.index, action.name)),
          );
        case 'setLayerEdge':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setLayerEdge(action.index, action.edge)),
          );
        case 'setMeshDetail':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setMeshDetail(action.detail)),
          );
        case 'addLayer':
          return shared.enqueue(shared.layerEdit(() => shared.actions.addLayer(action.texture)));
        case 'removeLayer':
          return shared.enqueue(shared.layerEdit(() => shared.actions.removeLayer(action.index)));
        case 'setMask':
          shared.setState({
            masks: {
              ...shared.state.masks,
              [action.tab]: { ...shared.state.masks[action.tab], ...action.mask },
            },
          });
          return;
        case 'setView':
          shared.setState({
            analysis: { ...shared.state.analysis, ...action.analysis },
            showReadout: action.showReadout ?? shared.state.showReadout,
            readout: (action.showReadout ?? shared.state.showReadout) ? shared.state.readout : null,
          });
          if (action.analysis) shared.showAnalysis();
          return;
        case 'setLayer':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setLayer(action.index, action.patch)),
          );
        case 'addWetCopy':
          return shared.enqueue(shared.layerEdit(() => shared.actions.addWetCopy(action.index)));
        case 'addCoverLayer':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.addCoverLayer(action.preset)),
          );
        case 'setLayerCover':
          return shared.enqueue(
            shared.layerEdit(() => shared.actions.setLayerCover(action.index, action.preset)),
          );
        case 'paintLayerFromImage':
          return shared.enqueue(
            shared.layerEdit(() =>
              shared.actions.paintLayerFromImage(
                action.index,
                action.image,
                action.fit,
                action.threshold,
              ),
            ),
          );
        case 'setLook':
          return shared.enqueue(shared.layerEdit(() => shared.actions.setLook(action.patch)));
        case 'setGrass':
          return shared.enqueue(shared.layerEdit(() => shared.actions.setGrass(action.patch)));
        case 'addStamp':
          return shared.enqueue(() => shared.actions.addStamp(action.name, action.bytes));
        case 'removeStamp':
          return shared.enqueue(shared.layerEdit(() => shared.actions.removeStamp(action.id)));
        case 'exportHeightmap':
          return shared.enqueue(shared.actions.exportHeightmap);
      }
    },
    settled: () => shared.queue,
    dispose() {
      if (shared.closing) return shared.closing;
      // A stroke still held is saved like a released one, and saves already queued finish:
      // closing the tool right after a stroke must not drop it.
      shared.endStroke();
      shared.stroking = false;
      cancelAnimationFrame(shared.frame);
      unsubscribePointer?.();
      unsubscribeKeys?.();
      ctx.surface?.capturePointer(false);
      ctx.surface?.setOverlay('terrain:cursor', null);
      ctx.surface?.setOverlay('terrain:locks', null);
      for (const key of shared.analysisShown)
        ctx.surface?.setPreviewMesh(`terrain-analysis:${key}`, null);
      shared.analysisShown.clear();
      shared.closing = shared.queue.then(async () => {
        // Preview files are written outside the undo history: never leave them for a deploy.
        if (shared.modelShown.size > 0 || shared.previewFiles.size > 0) {
          await shared.endModelPreview().catch(() => undefined);
        }
        shared.disposed = true;
        shared.engine.dispose();
        if (shared.countsTimer) clearTimeout(shared.countsTimer);
        if (shared.wetWarm) clearTimeout(shared.wetWarm);
        unsubscribeScene();
        unsubscribeHistory();
        shared.clearPreviews();
        for (const id of shared.warmModels.keys())
          ctx.surface?.setInstances?.(`scatter-warm:${id}`, null);
        shared.warmModels.clear();
        shared.hideForGenerate(false);
        for (const entity of shared.modelShown.values())
          ctx.surface?.setPreviewModel?.(entity, null);
        shared.modelShown.clear();
        for (const url of shared.blobUrls.splice(0)) URL.revokeObjectURL(url);
        shared.listeners.clear();
      });
      return shared.closing;
    },
  };

  await shared.enqueue(shared.loadOrFail);

  perfMeasure('open', openedAt);

  void shared.enqueue(shared.sweepOrphans);

  return shared.session;
}
