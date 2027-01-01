import type { Entity } from '@dcl/ecs';
import type { Coords, TerrainField } from '../field';
import { MAX_PAINT_LAYERS, parcelKey } from '../field';
import type { EngineReply, EngineRequest } from '../engine';
import { fieldData, parcelPatch } from '../engine';
import { startTerrainEngine } from '../engine-client';
import type { ScatterCopy, TerrainSettings } from '../codec';
import { NO_MASK } from '../masks';
import { NO_ANALYSIS } from '../analysis';
import { EffectiveField } from '../effective';
import type { GreyImage } from '../generate';
import { noWater, waterProbe } from '../water';
import type { WaterProbe } from '../water';
import { randomSource } from '../scatter';
import { decodeSettings } from '../codec';
import type { TerrainState } from './state';
import { COUNTS_INTERVAL_MS } from './state';
import type { Shared } from './shared';

/** The terrain session's state, its engine worker and its save queue. */
export function installCore(shared: Shared): void {
  const { ctx } = shared;

  shared.listeners = new Set<(state: TerrainState) => void>();

  shared.state = {
    status: 'loading',
    saving: false,
    error: null,
    hint: null,
    mode: 'sculpt',
    brush: {
      kind: 'raise',
      radius: 4,
      strength: 0.5,
      falloff: 'smooth',
      layer: 1,
      model: 0,
      paintMode: 'texture',
      scatterMode: 'models',
      mix: [],
      erase: false,
      tint: [196, 150, 90],
      holeFloor: true,
      stamp: 'hill',
      stampMode: 'raise',
      stampHeight: 2,
      stampRotation: 0,
      rotationJitter: 0,
      sizeJitter: 0,
      axis: 'free',
      lockPaint: false,
      waterStyle: 'lake',
      biome: 'forest',
    },
    flattenHeight: null,
    rampStart: null,
    generating: false,
    generatePicture: null,
    layers: [],
    maxLayers: MAX_PAINT_LAYERS,
    sceneImages: [],
    scatter: [],
    sceneModels: [],
    catalogModels: null,
    water: [],
    waterHover: null,
    adjusting: null,
    edges: { lock: true, falloff: 2 },
    meshDetail: 'balanced',
    cellSize: 0.25,
    canSculpt: !!ctx.surface,
    hasGround: false,
    layoutChanged: false,
    parcels: 0,
    triangles: 0,
    scatterTriangles: 0,
    triangleBudget: 0,
    maxHeight: 0,
    grassTriangles: 0,
    textures: 0,
    textureBudget: 0,
    materials: 0,
    materialBudget: 0,
    highest: 0,
    masks: { sculpt: NO_MASK, paint: NO_MASK, scatter: NO_MASK },
    analysis: NO_ANALYSIS,
    showReadout: false,
    readout: null,
    variation: { strength: 0, size: 24 },
    cliffProjection: true,
    breakUpRepeats: true,
    holeWall: 1,
    grass: {
      layers: [],
      height: 0.45,
      budget: 1000,
      color: [1, 1, 1],
      matchGround: true,
      avoidWater: true,
    },
    stamps: [],
  };

  const setState = (patch: Partial<TerrainState>) => {
    shared.state = { ...shared.state, ...patch };
    for (const listener of shared.listeners) listener(shared.state);
  };

  shared.settings = decodeSettings(null);

  shared.field = null;

  shared.settled = null;

  shared.waterMoves = new Map();

  shared.root = null;

  // The heavy work (preview geometry, bakes, counts) runs in the terrain engine, a worker
  // where the page can start one, on its own copy of the field. `touch` notes the parcels
  // the session changed; `ask` sends them before its request, so every request reads the
  // field as it was when sent.
  let engineField: TerrainField | null = null;

  let engineEdges: Float32Array | null = null;

  let engineSettings: TerrainSettings | null = null;

  shared.engine = startTerrainEngine(() => {
    engineField = null; // the page's own engine starts from the whole field
  });

  const enginePending = new Map<string, Coords>();

  /** The field as the bake reads it, kept up to date around each change. */
  let effective: EffectiveField | null = null;

  let effectiveLayers = '';

  let effectiveEdges: Float32Array | null = null;

  const effectivePending = new Map<string, Coords>();

  /** Counts changes to the field, so work read from it knows when it is stale. */
  let fieldVersion = 0;

  /**
   * Note parcels whose heights, paint, flags, tint or grass the session changed; `changed`
   * false only sends parcels already noted to the engine again.
   */
  const touch = (parcels: Iterable<Coords>, changed = true) => {
    if (changed) fieldVersion++;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      enginePending.set(key, parcel);
      effectivePending.set(key, parcel);
    }
  };

  /** Note a change across the whole field. */
  const touchAll = () => {
    fieldVersion++;
    engineField = null;
    effective = null;
  };

  const syncEngine = () => {
    if (!shared.field) return;
    const quiet = (p: Promise<unknown>) => void p.catch(() => {});
    if (engineField !== shared.field || engineEdges !== shared.field.edgeWeights) {
      quiet(
        shared.engine.request({
          kind: 'reset',
          field: fieldData(shared.field, shared.settings.edges),
          settings: shared.settings,
        }),
      );
      engineField = shared.field;
      engineEdges = shared.field.edgeWeights;
      engineSettings = shared.settings;
      enginePending.clear();
      return;
    }
    if (engineSettings !== shared.settings) {
      quiet(shared.engine.request({ kind: 'settings', settings: shared.settings }));
      engineSettings = shared.settings;
    }
    if (enginePending.size > 0) {
      const live = shared.field;
      const patches = [...enginePending.values()]
        .filter(p => live.isOwned(p))
        .map(p => parcelPatch(live, p));
      enginePending.clear();
      quiet(shared.engine.request({ kind: 'patch', patches }));
    }
  };

  /** Ask the engine; once more, in the page, if its worker stopped meanwhile. */
  const ask = async <K extends EngineRequest['kind']>(
    request: Extract<EngineRequest, { kind: K }>,
  ): Promise<EngineReply[K]> => {
    syncEngine();
    try {
      return await shared.engine.request(request);
    } catch (e) {
      if (shared.engine.inWorker || shared.disposed) throw e;
      syncEngine();
      return shared.engine.request(request);
    }
  };

  /** The field as the bake reads it now (`bakeField`), without working out all of it again. */
  const bakedNow = (): TerrainField => {
    const source = shared.field!;
    const layers = JSON.stringify(shared.settings.layers);
    if (
      !effective ||
      effective.source !== source ||
      effectiveLayers !== layers ||
      effectiveEdges !== source.edgeWeights
    ) {
      effective = new EffectiveField(source, shared.settings.layers);
      effectiveLayers = layers;
      effectiveEdges = source.edgeWeights;
      effectivePending.clear();
    }
    const n = source.cellsPerParcel;
    for (const parcel of effectivePending.values()) {
      if (!source.isOwned(parcel)) continue;
      const { col, row } = source.parcelOrigin(parcel);
      effective.update(col, row, col + n, row + n);
    }
    effectivePending.clear();
    return effective.field;
  };

  shared.countsTimer = null;

  /** Show the triangle and scatter counts soon: a stroke changes them every frame. */
  const showCountsSoon = () => {
    shared.countsTimer ??= setTimeout(() => {
      shared.countsTimer = null;
      if (shared.disposed) return;
      setState({
        triangles: shared.totalTriangles(),
        scatter: shared.scatterViews(),
        scatterTriangles: shared.totalScatterTriangles(),
      });
    }, COUNTS_INTERVAL_MS);
  };

  /** Chunk entity and the src this session last saw or wrote, by parcel key. */
  shared.chunks = new Map<string, { entity: Entity; parcel: Coords; src: string }>();

  /** Editor URL of each layer's texture. */
  shared.layerUrls = [];

  /** Textures the bakes name that the scene folder lacks, for the next commit to write. */
  shared.pendingTextures = {};

  /** Triangles each chunk draws, by parcel key, as last baked or previewed. */
  shared.chunkTriangles = new Map<string, number>();

  /** Scatter entities by `parcel|model`, and water entities by body id, with the src last seen. */
  shared.scatterEntities = new Map<string, { entity: Entity; src: string }>();

  shared.waterEntities = new Map<string, { entity: Entity; src: string }>();

  /** Materials each water model has, by its path, which names its content. */
  shared.waterMaterials = new Map<string, number>();

  /** Ripple entities an earlier build left under the water bodies, to remove. */
  shared.rippleEntities = [];

  /** Grass entities by parcel key, and the triangles each parcel's grass draws. */
  shared.grassEntities = new Map<string, { entity: Entity; src: string }>();

  shared.grassTriangles = new Map<string, number>();

  /** Creators' stamp images, read once, by stamp id. */
  shared.stampImages = new Map<string, GreyImage>();

  /** Every scattered copy, by parcel key; parcels whose copies changed since their last save. */
  shared.scatterCopies = new Map();

  shared.scatterDirty = new Map<string, Coords>();

  /** A number per copy, so the viewport's live copies move or go one by one. */
  const copyKeys = new WeakMap<ScatterCopy, number>();

  let nextCopyKey = 1;

  const copyKey = (copy: ScatterCopy) => {
    let key = copyKeys.get(copy);
    if (key === undefined) copyKeys.set(copy, (key = nextCopyKey++));
    return key;
  };

  /**
   * (parcel, model) pairs drawn as live copies instead of their baked model, by `parcel|model`,
   * with the baked entity hidden meanwhile, and the handover under way for each.
   */
  shared.liveScatter = new Map<
    string,
    { id: string; hidden: Entity | null; handover: { cancelled: boolean } | null }
  >();

  /** The pairs the stroke changed, to save and hand over; and those changed this frame. */
  shared.strokeScatter = new Map<string, { parcel: Coords; index: number }>();

  shared.frameScatter = new Map<string, { parcel: Coords; index: number }>();

  /** Whether this stroke draws its copies live, decided when it starts. */
  shared.strokeInstanced = false;

  /** Copies the held brush may still place, building up with time. */
  shared.scatterCarry = 0;

  /** A model of this stroke too wide to stand where it was painted, to say why nothing came. */
  shared.strokeTooWide = null;

  /** Models the viewport keeps loaded for live copies, by model id. */
  shared.warmModels = new Map<string, string>();

  shared.scatterProblems = new Map<string, string>();

  shared.random = randomSource(Date.now());

  /** Files of the terrain folder on disk or written by this session (a commit needn't repeat them). */
  shared.knownFiles = new Set<string>();

  /** Heights and paint before a Generate preview, to restore on cancel. */
  shared.generateBackup = null;

  /**
   * Scattered copies and water hidden while a Generate form previews: they stand at the old
   * heights until Apply bakes them on the new ground, so they would float or sink meanwhile.
   */
  let hiddenForGenerate: Entity[] = [];

  const hideForGenerate = (hide: boolean) => {
    if (hide === hiddenForGenerate.length > 0) return;
    if (hide) {
      hiddenForGenerate = [
        ...shared.scatterEntities.values(),
        ...shared.waterEntities.values(),
        ...shared.grassEntities.values(),
      ]
        .map(e => e.entity)
        .filter(e => e >= 0);
      ctx.surface?.setEntitiesHidden(hiddenForGenerate, true);
    } else {
      ctx.surface?.setEntitiesHidden(hiddenForGenerate, false);
      hiddenForGenerate = [];
    }
  };

  /** The pointer's modifier keys as last seen, so holding one mid-stroke takes effect. */
  shared.modifiers = { shift: false, ctrl: false, alt: false };

  /** The mode of the stroke under way, fixed when it starts. */
  shared.strokeMode = 'sculpt';

  /** The stroke under way paints the locked area. */
  shared.strokeLocks = false;

  /** What a biome stroke paints with, fixed when it starts. */
  shared.strokeBiome = null;

  /** Where the stroke started, which an axis lock keeps it in line with. */
  shared.strokeStart = null;

  /** The masks of the stroke under way, worked out when it starts. */
  shared.strokeMasks = null;

  /** Where water lies as the stroke found it, for models that avoid it; worked out on demand. */
  shared.strokeWet = null;

  /** The last probe worked out, kept while the field and the water stay as they were. */
  let wetCache: { version: number; water: unknown; field: unknown; probe: WaterProbe } | null =
    null;

  const currentWater = (): WaterProbe => {
    if (!shared.field || shared.settings.water.length === 0) return noWater;
    if (
      wetCache?.version === fieldVersion &&
      wetCache.water === shared.settings.water &&
      wetCache.field === shared.field
    ) {
      return wetCache.probe;
    }
    // Probing the whole field takes tens of milliseconds: worked out once, not each stroke.
    const probe = waterProbe(bakedNow(), shared.settings.water);
    wetCache = { version: fieldVersion, water: shared.settings.water, field: shared.field, probe };
    return probe;
  };

  const strokeWater = (): WaterProbe => (shared.strokeWet ??= currentWater());

  shared.wetWarm = null;

  /** Work the probe out while the scatter brush hovers, so the first dab does not wait. */
  const warmWater = () => {
    if (shared.wetWarm || shared.stroking || shared.state.mode !== 'scatter') return;
    shared.wetWarm = setTimeout(() => {
      shared.wetWarm = null;
      if (!shared.disposed && !shared.stroking) currentWater();
    }, 0);
  };

  /** Where the stroke last pressed its stamp, and the height under its start. */
  shared.lastStamp = null;

  shared.blobUrls = [];

  shared.disposed = false;

  /** Set by dispose: settles once the queued saves are done and the session is torn down. */
  shared.closing = null;

  shared.queue = Promise.resolve();

  /** `terrain.json` as this session last read or wrote it; null before the first load. */
  shared.settingsText = null;

  shared.loadFailed = false;

  // Stroke state
  shared.stroking = false;

  shared.hit = null;

  /** Where B went down, and whether the pointer sets the brush's size or strength. */
  shared.adjust = null;

  shared.lastFrame = 0;

  shared.frame = 0;

  shared.strokeDirty = new Map<string, Coords>();

  shared.previewed = new Map<string, Coords>();

  /** Per parcel, the handover in progress; a newer one, or clearing the previews, ends it. */
  shared.handovers = new Map<string, { cancelled: boolean }>();

  // A viewport that can only draw model files (Bevy) previews a stroke with baked chunks
  // written outside the undo history, at most every MODEL_PREVIEW_INTERVAL_MS.
  const modelPreview = () => ctx.surface?.preview === 'model';

  /** Parcels changed since their last model preview. */
  shared.modelDirty = new Map<string, Coords>();

  /** Chunk entities drawn with a preview model, by parcel key. */
  shared.modelShown = new Map<string, Entity>();

  /** Chunk files on disk or saved by this session: an undo step may point at any of them. */
  shared.keptFiles = new Set<string>();

  shared.forgetFiles = paths => {
    for (const path of paths) {
      shared.knownFiles.delete(path);
      shared.keptFiles.delete(path);
    }
  };

  /** Chunk files written only for a preview, deleted once the stroke is saved. */
  shared.previewFiles = new Set<string>();

  const enqueue = (job: () => Promise<void>) => {
    const run = shared.queue.then(async () => {
      if (shared.disposed) return;
      // A failed load's message stays until the creator retries.
      setState(shared.state.status === 'error' ? { saving: true } : { saving: true, error: null });
      try {
        await job();
      } catch (e) {
        setState({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        setState({ saving: false });
      }
    });
    shared.queue = run;
    return run;
  };

  Object.assign(shared, {
    setState,
    touch,
    touchAll,
    ask,
    bakedNow,
    showCountsSoon,
    copyKey,
    hideForGenerate,
    strokeWater,
    warmWater,
    modelPreview,
    enqueue,
  } satisfies Partial<Shared>);
}
