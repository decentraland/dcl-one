import type { Entity } from '@dcl/ecs';
import type { ToolKeyEvent, ToolPointerEvent } from '../../../renderer/types';
import type { EcsEdit, ToolContext, ToolSession } from '../../types';
import type { CellSize, Coords, EdgeSettings } from '../field';
import type { TerrainField } from '../field';
import type { EngineBake, EngineReply, EngineRequest } from '../engine';
import type {
  GrassSettings,
  MeshDetail,
  ScatterCopy,
  ScatterModel,
  TerrainSettings,
  WaterBody,
  WaterStyle,
} from '../codec';
import type { StrokeMask } from '../masks';
import type { GreyImage } from '../generate';
import type { GenerateRecipe, Preset } from '../generate';
import type { WaterProbe } from '../water';
import type { ScatterCopies, ScatterSource } from '../scatter';
import type { BiomeId } from '../biomes';
import type { TerrainEngineClient } from '../engine-client';
import type { Ground, GroundEdit } from './edits';
import type {
  TerrainMode,
  SculptKind,
  LayerPatch,
  TerrainScatterView,
  TerrainState,
  TerrainAction,
  ScatterPatchKey,
  LayerImage,
  LayerTexture,
} from './state';
import type { WaterMoves } from './water-points';

export type SaveWhat = {
  ground?: boolean;
  source?: boolean;
  water?: boolean;
  scatter?: boolean;
  /** Bake only these models' copies, by parcel key; absent: every model's. */
  scatterModels?: ReadonlyMap<string, ReadonlySet<number>>;
  /** The bodies as they lay before the edit, when it changes their levels too. */
  waterWas?: readonly WaterBody[];
};

export type SaveSnapshot = {
  field: TerrainField;
  baked: TerrainField | null;
  /** The ground as its water lies on it, when the save writes water, and `groundChanges` then. */
  waterGround: TerrainField | null;
  groundChanges: number;
  bake: Promise<EngineBake>;
  /** The edits not saved yet that the ground already had. */
  edits: ReadonlySet<GroundEdit>;
  /** The stroke still held then: the ground had only its first part. */
  held: GroundEdit | null;
  /** The session's moves of water points, and a copy of them as this save found them. */
  moves: { of: WaterMoves; copy: WaterMoves };
};

/**
 * What the session's modules share: its context, the values more than one of them uses and
 * the functions they call across.
 */
export interface Shared {
  ctx: ToolContext;
  listeners: Set<(state: TerrainState) => void>;
  state: TerrainState;
  setState: (patch: Partial<TerrainState>) => void;
  settings: TerrainSettings;
  field: TerrainField | null;
  root: Entity | null;
  engine: TerrainEngineClient;
  /**
   * Note parcels whose heights, paint, flags, tint or grass the session changed; `changed`
   * false only sends parcels already noted to the engine again.
   */
  touch: (parcels: Iterable<Coords>, changed?: boolean) => void;
  /** Note a change across the whole field. */
  touchAll: () => void;
  /** Ask the engine; once more, in the page, if its worker stopped meanwhile. */
  ask: <K extends EngineRequest['kind']>(
    request: Extract<EngineRequest, { kind: K }>,
  ) => Promise<EngineReply[K]>;
  /** The field as the bake reads it now (`bakeField`), without working out all of it again. */
  bakedNow: () => TerrainField;
  /**
   * The ground as last loaded or saved, as the bake reads it: what the water filled before
   * the edit under way.
   */
  settled: TerrainField | null;
  /** Where bodies' points went since the last load. */
  waterMoves: WaterMoves;
  countsTimer: ReturnType<typeof setTimeout> | null;
  /** Show the triangle and scatter counts soon: a stroke changes them every frame. */
  showCountsSoon: () => void;
  /** Chunk entity and the src this session last saw or wrote, by parcel key. */
  chunks: Map<string, { entity: Entity; parcel: Coords; src: string }>;
  /** Editor URL of each layer's texture. */
  layerUrls: string[];
  /** Textures the bakes name that the scene folder lacks, for the next commit to write. */
  pendingTextures: Record<string, Uint8Array>;
  /** Triangles each chunk draws, by parcel key, as last baked or previewed. */
  chunkTriangles: Map<string, number>;
  /** Scatter entities by `parcel|model`, and water entities by body id, with the src last seen. */
  scatterEntities: Map<string, { entity: Entity; src: string }>;
  waterEntities: Map<string, { entity: Entity; src: string }>;
  /** Materials each water model has, by its path, which names its content. */
  waterMaterials: Map<string, number>;
  /** Ripple entities an earlier build left under the water bodies, to remove. */
  rippleEntities: Entity[];
  /** Grass entities by parcel key, and the triangles each parcel's grass draws. */
  grassEntities: Map<string, { entity: Entity; src: string }>;
  grassTriangles: Map<string, number>;
  /** Creators' stamp images, read once, by stamp id. */
  stampImages: Map<string, GreyImage>;
  /** Every scattered copy, by parcel key; parcels whose copies changed since their last save. */
  scatterCopies: ScatterCopies;
  scatterDirty: Map<string, Coords>;
  copyKey: (copy: ScatterCopy) => number;
  /**
   * (parcel, model) pairs drawn as live copies instead of their baked model, by `parcel|model`,
   * with the baked entity hidden meanwhile, and the handover under way for each.
   */
  liveScatter: Map<
    string,
    { id: string; hidden: Entity | null; handover: { cancelled: boolean } | null }
  >;
  /** The pairs the stroke changed, to save and hand over; and those changed this frame. */
  strokeScatter: Map<string, { parcel: Coords; index: number }>;
  frameScatter: Map<string, { parcel: Coords; index: number }>;
  /** Whether this stroke draws its copies live, decided when it starts. */
  strokeInstanced: boolean;
  /** Copies the held brush may still place, building up with time. */
  scatterCarry: number;
  /** A model of this stroke too wide to stand where it was painted, to say why nothing came. */
  strokeTooWide: { name: string; reach: number } | null;
  /** Models the viewport keeps loaded for live copies, by model id. */
  warmModels: Map<string, string>;
  scatterProblems: Map<string, string>;
  random: () => number;
  /** Files of the terrain folder on disk or written by this session (a commit needn't repeat them). */
  knownFiles: Set<string>;
  /** Note files deleted from the scene folder, so an edit that bakes one again writes it. */
  forgetFiles: (paths: Iterable<string>) => void;
  /** The ground before a Generate preview, and the recipe previewed. */
  generateBackup: { heights: Float32Array; paint: Uint8Array; recipe: GenerateRecipe } | null;
  hideForGenerate: (hide: boolean) => void;
  /** The pointer's modifier keys as last seen, so holding one mid-stroke takes effect. */
  modifiers: { shift: boolean; ctrl: boolean; alt: boolean };
  /** The mode of the stroke under way, fixed when it starts. */
  strokeMode: TerrainMode;
  /** The stroke under way paints the locked area. */
  strokeLocks: boolean;
  /** What a biome stroke paints with, fixed when it starts. */
  strokeBiome: {
    layer: number;
    picks: { index: number; weight: number; scale?: [number, number] }[];
    grass: boolean;
  } | null;
  /** Where the stroke started, which an axis lock keeps it in line with. */
  strokeStart: { x: number; y: number; z: number } | null;
  /** The masks of the stroke under way, worked out when it starts. */
  strokeMasks: StrokeMask | null;
  /** Work the stroke's masks out from the ground as it is now. */
  readStrokeMasks: () => void;
  /** Where water lies as the stroke found it, for models that avoid it; worked out on demand. */
  strokeWet: WaterProbe | null;
  strokeWater: () => WaterProbe;
  wetWarm: ReturnType<typeof setTimeout> | null;
  /** Work the probe out while the scatter brush hovers, so the first dab does not wait. */
  warmWater: () => void;
  /** Where the stroke last pressed its stamp, and the height under its start. */
  lastStamp: { x: number; z: number } | null;
  blobUrls: string[];
  disposed: boolean;
  /** Set by dispose: settles once the queued saves are done and the session is torn down. */
  closing: Promise<void> | null;
  queue: Promise<void>;
  /** `terrain.json` as this session last read or wrote it; null before the first load. */
  settingsText: string | null;
  /** The last load failed, so memory may not match the scene; only a load that works clears it. */
  loadFailed: boolean;
  stroking: boolean;
  hit: { x: number; y: number; z: number } | null;
  /** Where B went down, and whether the pointer sets the brush's size or strength. */
  adjust: { kind: 'size' | 'strength'; center: { x: number; y: number; z: number } } | null;
  lastFrame: number;
  frame: number;
  strokeDirty: Map<string, Coords>;
  /** The stroke under way, as an edit the scene's files don't hold yet. */
  heldEdit: GroundEdit | null;
  /** Edits whose saves wait in the queue, oldest first. */
  waitingEdits: GroundEdit[];
  /** How many times a queued action changed the whole ground, strokes apart. */
  groundChanges: number;
  /** Remember the ground as it is before an edit changes it. */
  beginEdit: () => GroundEdit;
  /** Queue the save of an edit just made; `done` follows once it is saved. */
  saveEdit: (edit: GroundEdit, done: (edit: GroundEdit) => Promise<void> | void) => Promise<void>;
  /** Change the live ground from a queued action, and what a held stroke started from with it. */
  changeGround: <T>(change: (ground: Ground) => T) => T;
  /** Remember which saved ground a parcel file is made from. */
  noteGroundFile: (bytes: Uint8Array, snapshot: SaveSnapshot, parcel: Coords) => void;
  /** Note which edits the parcel files just written hold. */
  noteWritten: (files: Uint8Array[]) => void;
  /** After a failed save: note the parcel files that reached the scene all the same. */
  noteLanded: (files: Record<string, Uint8Array>) => Promise<void>;
  /**
   * Take the ground and copies just read from the scene, with the edits not saved yet made on
   * them again: their saves are still to come, and the ground must show what those write.
   */
  takeGround: (field: TerrainField, copies: ScatterCopies) => void;
  previewed: Map<string, Coords>;
  /** Per parcel, the handover in progress; a newer one, or clearing the previews, ends it. */
  handovers: Map<string, { cancelled: boolean }>;
  modelPreview: () => boolean;
  /** Parcels changed since their last model preview. */
  modelDirty: Map<string, Coords>;
  /** Chunk entities drawn with a preview model, by parcel key. */
  modelShown: Map<string, Entity>;
  /** Chunk files on disk or saved by this session: an undo step may point at any of them. */
  keptFiles: Set<string>;
  /** Chunk files written only for a preview, deleted once the stroke is saved. */
  previewFiles: Set<string>;
  enqueue: (job: () => Promise<void>) => Promise<void>;
  /** The scene's entities showing a baked ground chunk, scatter or water file. */
  /** The mesh entities under a water body: ripples an earlier build of the tool added. */
  readRipples: () => Promise<Entity[]>;
  readBaked: () => Promise<{
    ground: Map<string, { entity: Entity; parcel: Coords; src: string }>;
    scatter: Map<string, { entity: Entity; src: string }>;
    water: Map<string, { entity: Entity; src: string }>;
    grass: Map<string, { entity: Entity; src: string }>;
  }>;
  bakedSignature: (baked: {
    ground: Map<string, { src: string }>;
    scatter: Map<string, { src: string }>;
    water: Map<string, { src: string }>;
    grass: Map<string, { src: string }>;
  }) => string;
  totalTriangles: () => number;
  totalScatterTriangles: () => number;
  scatterViews: () => TerrainScatterView[];
  /**
   * The state the panel lists from the settings: scatter models, water and the totals. The
   * brush's models start loading here too, so the first dab draws its copies.
   */
  showLists: () => void;
  countUseSoon: () => undefined;
  summarize: (layout: { parcels: Coords[] }) => void;
  /** The settings the panel shows beside the layers. */
  showSettings: () => void;
  loadField: (layout: {
    base: Coords;
    parcels: Coords[];
  }) => Promise<{ field: TerrainField; problems: string[] }>;
  clearPreviews: () => void;
  /** Show a pair's baked model again and take its live copies away. */
  dropLiveScatter: (key: string) => void;
  /**
   * Draw the given pairs' copies live, as their bake would place them, and hide their baked
   * models: a dab shows its copies the next frame, and an erased copy goes at once.
   */
  showLiveScatter: (pairs: Iterable<{ parcel: Coords; index: number }>) => void;
  /** Keep the brush's models loaded in the viewport, so a first dab draws at once. */
  warmScatterModels: (indices: number[]) => void;
  /**
   * Start loading the brush's models as soon as they are in it (added, ticked, or there when
   * the tool opens): their source for the brush, and the model in the viewport, which keeps
   * copies sent while it loads and draws them once it has. Models gone from the list let go.
   */
  warmBrush: () => void;
  /**
   * Take the saved pairs' live copies away once the viewport shows their new baked model, and
   * show that model again: before then it would show the copies from before the stroke.
   */
  handOverScatter: (keys: Iterable<string>) => void;
  /** Load, and on failure leave the panel in its error state instead of loading forever. */
  loadOrFail: () => Promise<void>;
  /**
   * The texture path an image gives a layer, and the bytes to copy in when it is not
   * already in the layer folder. Throws when the image can't be a texture.
   */
  layerImage: (
    layerId: string,
    image: LayerImage,
  ) => Promise<
    | { name: string; texture: string; bytes: null }
    | { name: string; texture: string; bytes: Uint8Array<ArrayBufferLike> }
  >;
  /** Where each layer's texture loads from, and the built-in textures the scene folder lacks. */
  loadLayers: () => Promise<void>;
  /** The textures the scene folder lacks, for the next commit to write. */
  takePendingTextures: () => Record<string, Uint8Array<ArrayBufferLike>>;
  load: () => Promise<void>;
  /** Outline the locked area, or remove the outline when nothing is locked. */
  drawLocks: () => void;
  sweepOrphans: () => Promise<void>;
  /**
   * Remove scattered copies that reach past the scene's parcels (placed before the scatter
   * brush kept them inside), so the bake stays within the scene. One undo step, saying so.
   */
  tidyScatter: () => Promise<void>;
  /** A scatter model's source, read once per session; a failure is shown on the model. */
  scatterSource: (model: ScatterModel) => Promise<ScatterSource>;
  /** Edits that bake one parcel's scattered copies, a file and an entity per model. */
  saveScatter: (
    parcel: Coords,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
    baked0?: TerrainField,
    only?: ReadonlySet<number>,
  ) => Promise<void>;
  /** Edits that bake water bodies again over the ground as it is now. */
  saveWater: (
    bodies: WaterBody[],
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
    baked?: TerrainField,
  ) => Promise<void>;
  /**
   * What a save of the given parcels writes, frozen now: their heights rounded as files keep
   * them, a copy of the field, and the engine's bake of it. A save waits its turn in the
   * queue while the creator may already be on the next stroke; it writes this, not that.
   */
  snapshotSave: (parcels: Coords[], what?: SaveWhat) => SaveSnapshot;
  /**
   * Files and edits that save the given parcels' current heights and paint, the copies
   * scattered on them, their grass, and the water (which may now hold more or less).
   * `ground: false` keeps the ground models; `source` still saves the parcels' files.
   */
  saveParcels: (
    parcels: Coords[],
    what?: SaveWhat,
    snapshot?: SaveSnapshot,
  ) => Promise<{ files: Record<string, Uint8Array<ArrayBufferLike>>; ecs: EcsEdit[] }>;
  /**
   * Rebake the scatter and grass of the parcels the given bodies fill (as they were and as
   * they are), so copies and grass that avoid water follow a body as it comes, rises or goes.
   */
  saveAroundWater: (
    bodies: WaterBody[],
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => Promise<void>;
  /**
   * Take each parcel's live preview away once the viewport shows its saved model, and show
   * the chunk again: before that, it would show the model from before the stroke. A viewport
   * that cannot tell when a model is shown gets its usual swap time.
   */
  handOver: (parcels: Coords[]) => void;
  removePreview: (key: string) => void | undefined;
  /**
   * Draw parcels as their bake would: the ground, its triangles split by layer. The engine
   * builds the geometry; one request is out at a time, and parcels changed meanwhile go in
   * the next, so a stroke previews as fast as the engine keeps up.
   */
  drawPreview: (parcels: Iterable<Coords>) => void;
  /** Parcels with an analysis mesh drawn (Babylon), by key. */
  analysisShown: Set<string>;
  /** Show the analysis view as it is set now over every parcel, in either viewport. */
  showAnalysis: () => void;
  queueModelPreview: (parcels: Iterable<Coords>) => void;
  /** Draw the saved models again on the parcels showing a preview model, except on `kept`. */
  dropModelPreviews: (kept: ReadonlyMap<string, Coords>) => void;
  /** After a save: draw the saved models again and delete the preview files nothing uses. */
  endModelPreview: () => Promise<void>;
  /** Have the viewport load again a saved chunk model that could not load. */
  watchSavedModels: (keys: Iterable<string>) => void;
  /** Commit, then learn the ids of entities the commit created. */
  commit: (edits: { files?: Record<string, Uint8Array>; ecs?: EcsEdit[] }) => Promise<void>;
  /** The sculpt brush the modifier keys make of the chosen one: Ctrl smooths, Shift inverts. */
  sculptKind: () => SculptKind;
  /**
   * What water put at `point` would fill: its level, area and outline, and whether it is open
   * (no hollow holds it, so it spreads to the scene's edge). Null where no water fits.
   */
  waterAt: (point: { x: number; z: number }) => {
    level: number;
    open: boolean;
    region: Uint8Array;
    lines: { x: number; z: number }[][];
  } | null;
  /** Why a click at `point` puts no water there, for the panel to say; null when it does. */
  waterBlock: (
    point: { x: number; z: number },
    water: { level: number; open: boolean } | null,
    /** Where the water would fill from, when that is not the click. */
    from?: { x: number; z: number },
  ) => string | null;
  /** Whether `point` is over a parcel the scene gained since the terrain was made. */
  bareParcelAt: (point: { x: number; z: number }) => boolean;
  drawCursor: () => void;
  /** Where the brush last went down this stroke, which the next frame continues from. */
  lastApplied: { x: number; z: number } | null;
  /** Scatter the models' copies under the brush for `dt` seconds; the parcels it changed. */
  placeCopies: (
    at: { x: number; z: number },
    dt: number,
    models: { index: number; model: ScatterModel }[],
    mask: StrokeMask,
  ) => Coords[];
  /** Note copies of these models changed on these parcels, for the live view and the save. */
  noteScatter: (changed: Coords[], indices: number[]) => void;
  step: () => void;
  flattenTarget: number | undefined;
  endStroke: () => void;
  /** The models the scatter brush places or erases. */
  brushModels: () => number[];
  /** A point kept on the line the axis lock draws through the stroke's start. */
  onAxis: (point: { x: number; y: number; z: number }) => { x: number; y: number; z: number };
  /** What the readout says about a point: height, slope and the layer drawn there. */
  readoutAt: (point: {
    x: number;
    y: number;
    z: number;
  }) => { height: number; slope: number; layer: string } | null;
  /** Alt+click: take the height under the pointer for Flatten, or its layer for Paint. */
  pick: (point: { x: number; y: number; z: number }) => void;
  rampClick: (point: { x: number; y: number; z: number }) => void;
  addWaterAt: (point: { x: number; z: number }) => void;
  isRamp: () => boolean;
  /** Where a stroke first meets the ground: its axis lock, stamp and Flatten heights start there. */
  beginStrokeAt: (point: { x: number; y: number; z: number }) => void;
  onPointer: (event: ToolPointerEvent) => void;
  /**
   * Keys over the viewport: `[` `]` size, Shift+`[` `]` strength, B held size and Shift+B
   * held strength, 1–9 pick, Esc cancels.
   */
  onKey: (event: ToolKeyEvent) => boolean;
  /** A scatter model read from its file, with the settings a new one starts with. */
  newScatterModel: (src: string, name: string, others?: ScatterModel[]) => Promise<ScatterModel>;
  /**
   * What a biome stroke paints with, from the terrain as it is: the biome's layer, the
   * models of it the terrain has with the biome's weights, and whether it grows grass.
   * Null until its layer is there; `complete` once every model is too.
   */
  biomeSetup: (id: BiomeId) => {
    layer: number;
    picks: { index: number; weight: number; scale?: [number, number] }[];
    grass: boolean;
    complete: boolean;
  } | null;
  actions: {
    create(replaceGround: boolean, preset?: Preset): Promise<void>;
    remove(): Promise<void>;
    /** Spreads the terrain over the scene's parcels; `shape` edits the spread field before it is saved. */
    sync(shape?: (field: TerrainField) => void): Promise<void>;
    setEdges(edges: EdgeSettings): Promise<void>;
    listImages(): Promise<void>;
    setLayerTexture(index: number, image: LayerImage): Promise<void>;
    renameLayer(index: number, name: string): Promise<void>;
    addLayer(choice?: LayerTexture): Promise<void>;
    removeLayer(index: number): Promise<void>;
    setLayerEdge(index: number, edge: number): Promise<void>;
    setMeshDetail(detail: MeshDetail): Promise<void>;
    fill(height: number): Promise<void>;
    setMode(mode: TerrainMode): void;
    previewGenerate(recipe: GenerateRecipe): Promise<void>;
    applyGenerate(): Promise<void>;
    cancelGenerate(): Promise<void>;
    raiseBase(amount: number, moveItems: boolean): Promise<void>;
    setCellSize(cellSize: CellSize): Promise<void>;
    setWater(
      id: string,
      level?: number,
      style?: WaterStyle,
      depth?: Extract<TerrainAction, { type: 'setWater' }>['depth'],
    ): Promise<void>;
    removeWater(id: string): Promise<void>;
    listModels(): Promise<void>;
    addScatterModel(source: { src: string } | { catalogId: string }): Promise<void>;
    prepareBiome(id: BiomeId): Promise<void>;
    setScatterModel(
      index: number,
      patch: Partial<Pick<ScatterModel, ScatterPatchKey>>,
    ): Promise<void>;
    removeScatterModel(index: number): Promise<void>;
    rebakeAll(next: TerrainSettings): Promise<void>;
    setLayer(index: number, patch: LayerPatch): Promise<void>;
    addWetCopy(index: number): Promise<void>;
    setLayerCover(index: number, presetId: string | null): Promise<void>;
    paintLayerFromImage(
      index: number,
      image: GreyImage,
      fit: 'stretch' | 'crop',
      threshold: number,
    ): Promise<void>;
    addCoverLayer(presetId: string): Promise<void>;
    setLook(
      patch: Partial<
        Pick<TerrainSettings, 'variation' | 'cliffProjection' | 'breakUpRepeats' | 'holeWall'>
      >,
    ): Promise<void>;
    setGrass(patch: Partial<GrassSettings>): Promise<void>;
    addStamp(name: string, bytes: Uint8Array): Promise<void>;
    removeStamp(id: string): Promise<void>;
    exportHeightmap(): Promise<void>;
  };
  /**
   * A layer edit changes the settings and paint in memory before it saves them; if it
   * fails, read them back from the scene and keep the error for the panel.
   */
  layerEdit: (edit: () => Promise<void>) => () => Promise<void>;
  session: ToolSession<TerrainState, TerrainAction>;
}
