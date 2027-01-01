import type { Entity } from '@dcl/ecs';
import type { EcsEdit } from '../../types';
import type { Coords } from '../field';
import { TerrainField, parcelKey } from '../field';
import {
  TERRAIN_DIR,
  decodeScatter,
  grassOfPath,
  scatterOfPath,
  scatterPath,
  waterOfPath,
} from '../codec';
import { lockOutline } from '../masks';
import { STAMP_PRESETS } from '../stamps';
import { GRASS_CARD_PATH } from '../grass';
import { readHeightmap } from '../heightmap';
import type { ScatterCopies } from '../scatter';
import { parseGlb } from '../scatter';
import { WATER_NORMAL_PATH, coveredWater, depthColours } from '../water';
import { BUILTIN_TEXTURES, starterTextureBytes } from '../layers';
import { fitTexture, readImageInfo, textureProblem } from '../image';
import { clampPaint, layerTexturePath } from '../layer-edits';
import {
  CHUNK_DIR,
  SETTINGS_PATH,
  decodeParcelInto,
  decodeSettings,
  isBakedPath,
  isLayerTexturePath,
  parcelOfChunkPath,
  sourcePath,
} from '../codec';
import { bakeField } from '../bake';
import { moveDryPoints } from './water-points';
import type { GltfValue, TerrainScatterView, TerrainWaterView, LayerImage } from './state';
import {
  GLTF,
  TRANSFORM,
  GROUND,
  MESH_RENDERER,
  TRIANGLES_PER_PARCEL_BUDGET,
  textOf,
  LOCK_COLOR,
  scatterKey,
  mimeOf,
} from './state';
import type { Shared } from './shared';

/** The terrain session's reading the terrain from the scene, and the counts and lists the panel shows. */
export function installLoad(shared: Shared): void {
  const { ctx } = shared;

  /** The scene's entities showing a baked ground chunk, scatter or water file. */
  /** The mesh entities under a water body: ripples an earlier build of the tool added. */
  const readRipples = async () => {
    const water = new Set([...shared.waterEntities.values()].map(w => w.entity));
    const meshes = new Set((await ctx.scene.query(MESH_RENDERER)).map(({ entity }) => entity));
    if (meshes.size === 0) return [];
    return (await ctx.scene.query<{ parent?: number }>(TRANSFORM))
      .filter(
        ({ entity, value }) =>
          meshes.has(entity) && value.parent !== undefined && water.has(value.parent as Entity),
      )
      .map(({ entity }) => entity);
  };

  /** Remove the ripple entities an earlier build left, in one save. */
  const removeRipples = async () => {
    if (shared.rippleEntities.length === 0) return;
    await shared.enqueue(async () => {
      const ecs: EcsEdit[] = shared.rippleEntities.map(entity => ({ op: 'removeEntity', entity }));
      shared.rippleEntities = [];
      if (ecs.length > 0) await shared.commit({ files: {}, ecs });
    });
  };

  const readBaked = async () => {
    const ground = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
    const scatter = new Map<string, { entity: Entity; src: string }>();
    const water = new Map<string, { entity: Entity; src: string }>();
    const grass = new Map<string, { entity: Entity; src: string }>();
    for (const { entity, value } of await ctx.scene.query<GltfValue>(GLTF)) {
      const parcel = parcelOfChunkPath(value.src);
      const scattered = scatterOfPath(value.src);
      const body = waterOfPath(value.src);
      const grown = grassOfPath(value.src);
      if (parcel) ground.set(parcelKey(parcel), { entity, parcel, src: value.src });
      else if (scattered) {
        scatter.set(scatterKey(scattered.parcel, scattered.model), { entity, src: value.src });
      } else if (body) water.set(body, { entity, src: value.src });
      else if (grown) grass.set(parcelKey(grown), { entity, src: value.src });
    }
    return { ground, scatter, water, grass };
  };

  const bakedSignature = (baked: {
    ground: Map<string, { src: string }>;
    scatter: Map<string, { src: string }>;
    water: Map<string, { src: string }>;
    grass: Map<string, { src: string }>;
  }) =>
    [baked.ground, baked.scatter, baked.water, baked.grass]
      .map(map =>
        [...map]
          .map(([key, { src }]) => `${key}=${src}`)
          .sort()
          .join(','),
      )
      .join('#');

  const totalTriangles = () => {
    let triangles = 0;
    for (const key of shared.chunks.keys()) triangles += shared.chunkTriangles.get(key) ?? 0;
    return triangles;
  };

  const totalScatterTriangles = () => {
    let triangles = 0;
    for (const copies of shared.scatterCopies.values()) {
      for (const copy of copies) triangles += shared.settings.scatter[copy.model]?.triangles ?? 0;
    }
    return triangles;
  };

  const scatterViews = (): TerrainScatterView[] =>
    shared.settings.scatter.map((model, index) => {
      let copies = 0;
      for (const list of shared.scatterCopies.values())
        for (const c of list) if (c.model === index) copies++;
      return { ...model, copies, problem: shared.scatterProblems.get(model.src) ?? null };
    });

  const waterViews = (): TerrainWaterView[] => {
    const { water } = shared.settings;
    const drawn = (body: { id: string }) => shared.waterEntities.has(body.id);
    const covered =
      shared.field && !water.every(drawn)
        ? coveredWater(shared.bakedNow(), water)
        : new Set<string>();
    return water.map(body => ({
      ...body,
      empty: !drawn(body),
      covered: !drawn(body) && covered.has(body.id),
    }));
  };

  /**
   * The state the panel lists from the settings: scatter models, water and the totals. The
   * brush's models start loading here too, so the first dab draws its copies.
   */
  const showLists = () => {
    shared.setState({
      scatter: scatterViews(),
      water: waterViews(),
      scatterTriangles: totalScatterTriangles(),
      brush: {
        ...shared.state.brush,
        model: Math.max(0, Math.min(shared.state.brush.model, shared.settings.scatter.length - 1)),
      },
    });
    shared.warmBrush();
  };

  const totalGrassTriangles = () => {
    let triangles = 0;
    for (const key of shared.chunks.keys()) triangles += shared.grassTriangles.get(key) ?? 0;
    return triangles;
  };

  /** The materials of the water models in the scene, read from the files not baked this session. */
  const waterMaterialCount = async () => {
    let count = 0;
    for (const { src } of [...shared.waterEntities.values()]) {
      if (!shared.waterMaterials.has(src)) {
        const bytes = await ctx.files.read(src);
        if (!bytes) continue;
        try {
          shared.waterMaterials.set(src, parseGlb(bytes).json.materials?.length ?? 0);
        } catch {
          continue; // a file that isn't a model has none to count
        }
      }
      count += shared.waterMaterials.get(src)!;
    }
    return count;
  };

  /** The count begun last: an earlier one that ends after it must not overwrite its totals. */
  let lastCount = 0;

  /**
   * The textures and materials the baked files use (ground layers drawn, water, grass), the
   * highest ground, and the grass of parcels not baked this session, as the engine counts them.
   */
  const countUse = async () => {
    if (!shared.field) return;
    const count = ++lastCount;
    const live = shared.field;
    const missing = [...shared.chunks.values()]
      .map(c => c.parcel)
      .filter(p => live.isOwned(p) && !shared.grassTriangles.has(parcelKey(p)));
    const usage = await shared.ask({ kind: 'usage', parcels: missing });
    if (shared.disposed || shared.field !== live) return;
    for (const { parcel, triangles } of usage.grass) {
      const key = parcelKey(parcel);
      if (!shared.grassTriangles.has(key)) shared.grassTriangles.set(key, triangles);
    }
    const layers = usage.layers.map(i => shared.settings.layers[i]).filter(Boolean);
    const textures = new Set(layers.map(l => l.texture));
    if (shared.waterEntities.size > 0) textures.add(WATER_NORMAL_PATH);
    // Each drawn body with depth colours holds its own gradient image.
    for (const body of shared.settings.water) {
      if (shared.waterEntities.has(body.id) && depthColours(body)) textures.add(`depth:${body.id}`);
    }
    const water = await waterMaterialCount();
    if (shared.disposed || shared.field !== live || count !== lastCount) return;
    const grass = totalGrassTriangles() > 0;
    if (grass) textures.add(GRASS_CARD_PATH);
    const n = shared.chunks.size || 1;
    shared.setState({
      textures: textures.size,
      materials: layers.length + water + (grass ? 1 : 0),
      textureBudget: Math.floor(10 * Math.log2(n + 1)),
      materialBudget: Math.floor(20 * Math.log2(n + 1)),
      highest: Math.round(usage.highest * 100) / 100,
      grassTriangles: totalGrassTriangles(),
    });
  };

  const countUseSoon = () =>
    void countUse().catch(e =>
      shared.setState({ error: e instanceof Error ? e.message : String(e) }),
    );

  /** Count the triangles of chunks not counted yet, in the engine, then show them. */
  const countTriangles = async () => {
    if (!shared.field) return;
    const live = shared.field;
    const missing = [...shared.chunks]
      .filter(([key, chunk]) => !shared.chunkTriangles.has(key) && live.isOwned(chunk.parcel))
      .map(([, chunk]) => chunk.parcel);
    if (missing.length === 0) return;
    const counted = await shared.ask({ kind: 'triangles', parcels: missing });
    if (shared.disposed || shared.field !== live) return;
    for (const { parcel, triangles } of counted) {
      const key = parcelKey(parcel);
      if (!shared.chunkTriangles.has(key)) shared.chunkTriangles.set(key, triangles);
    }
    shared.setState({ triangles: totalTriangles() });
  };

  const summarize = (layout: { parcels: Coords[] }) => {
    const sameParcels =
      shared.chunks.size === layout.parcels.length &&
      layout.parcels.every(p => shared.chunks.has(parcelKey(p)));
    if (shared.field) {
      // Counted in the engine, so opening shows the panel before every chunk is counted.
      void countTriangles().catch(e =>
        shared.setState({ error: e instanceof Error ? e.message : String(e) }),
      );
      countUseSoon();
    }
    shared.setState({
      layoutChanged: shared.chunks.size > 0 && !sameParcels,
      parcels: layout.parcels.length,
      triangles: totalTriangles(),
      triangleBudget: layout.parcels.length * TRIANGLES_PER_PARCEL_BUDGET,
      maxHeight: shared.field?.maxHeight ?? 0,
    });
  };

  /** The settings the panel shows beside the layers. */
  const showSettings = () =>
    shared.setState({
      variation: shared.settings.variation,
      cliffProjection: shared.settings.cliffProjection,
      breakUpRepeats: shared.settings.breakUpRepeats,
      holeWall: shared.settings.holeWall,
      grass: shared.settings.grass,
      stamps: [
        ...STAMP_PRESETS.map(p => ({ id: p.id, name: p.name, custom: false })),
        ...shared.settings.stamps.map(st => ({ id: st.id, name: st.name, custom: true })),
      ],
    });

  /**
   * Read a terrain file; null when the scene has none. One it has but can't read now stops the
   * load: taken as missing, the next save would write it empty. `expected` tells that the file
   * must be there, for when the listing failed too.
   */
  const readListed = async (path: string, expected = false) => {
    const bytes = await ctx.files.read(path);
    const { knownFiles } = shared;
    if (!bytes && (knownFiles.has(path) || (expected && knownFiles.size === 0))) {
      throw new Error(`The terrain file ${path} could not be read. Try again.`);
    }
    return bytes;
  };

  const loadField = async (layout: { base: Coords; parcels: Coords[] }) => {
    const next = new TerrainField(layout, shared.settings.edges, shared.settings.cellSize);
    const problems: string[] = [];
    await Promise.all(
      layout.parcels.map(async parcel => {
        const bytes = await readListed(sourcePath(parcel), shared.chunks.has(parcelKey(parcel)));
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

  /** Load, and on failure leave the panel in its error state instead of loading forever. */
  const loadOrFail = async () => {
    try {
      await load();
      shared.loadFailed = false;
    } catch (e) {
      shared.loadFailed = true;
      shared.field = null;
      shared.setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const blobUrl = (bytes: Uint8Array, type: string) => {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    shared.blobUrls.push(url);
    return url;
  };

  /**
   * The texture path an image gives a layer, and the bytes to copy in when it is not
   * already in the layer folder. Throws when the image can't be a texture.
   */
  const layerImage = async (layerId: string, image: LayerImage) => {
    const name = 'path' in image ? image.path.split('/').pop()! : image.name;
    const read = 'path' in image ? await ctx.files.read(image.path) : image.bytes;
    if (!read) throw new Error(`${name} could not be read.`);
    // A texture already in the layer folder is used as it is; any other image is copied in,
    // redrawn first when its size or encoding is one a viewer may not show.
    if ('path' in image && isLayerTexturePath(image.path) && !textureProblem(name, read))
      return { name, texture: image.path, bytes: null };
    const { bytes, note } = await fitTexture(name, read);
    const problem = textureProblem(name, bytes);
    if (problem) throw new Error(problem);
    if (note) shared.setState({ hint: note });
    return { name, texture: layerTexturePath(layerId, bytes, readImageInfo(bytes)!), bytes };
  };

  /** Where each layer's texture loads from, and the built-in textures the scene folder lacks. */
  const loadLayers = async () => {
    for (const url of shared.blobUrls.splice(0)) URL.revokeObjectURL(url);
    const urls: string[] = [];
    const known = shared.pendingTextures;
    const pending: Record<string, Uint8Array> = {};
    const read = async (path: string) => {
      const bytes = pending[path] ?? known[path];
      if (bytes) pending[path] = bytes;
      return bytes ?? (await ctx.files.read(path));
    };
    for (const layer of shared.settings.layers) {
      let bytes = await read(layer.texture);
      const starter = BUILTIN_TEXTURES.find(s => s.texture === layer.texture);
      if (!bytes && starter) {
        bytes = await starterTextureBytes(starter);
        pending[layer.texture] = bytes;
      }
      urls.push(bytes ? blobUrl(bytes, mimeOf(layer.texture)) : (starter?.url ?? ''));
    }
    shared.layerUrls = urls;
    shared.pendingTextures = pending;
    shared.setState({
      layers: shared.settings.layers.map((layer, i) => ({
        id: layer.id,
        name: layer.name,
        url: urls[i],
        texture: layer.texture,
        edge: layer.edge,
        rule: layer.rule,
        color: layer.color,
        roughness: layer.roughness,
        cover: layer.cover,
      })),
      brush: {
        ...shared.state.brush,
        layer: Math.min(shared.state.brush.layer, shared.settings.layers.length - 1),
      },
    });
  };

  /** The textures the scene folder lacks, for the next commit to write. */
  const takePendingTextures = () => {
    const files = shared.pendingTextures;
    shared.pendingTextures = {};
    return files;
  };

  const load = async () => {
    shared.clearPreviews();
    shared.generateBackup = null;
    shared.hideForGenerate(false);
    const layout = await ctx.scene.layout();
    const baked = await readBaked();
    shared.knownFiles.clear();
    const listed = await ctx.files.list(TERRAIN_DIR);
    // An undo or redo deletes files too. An empty list may be a failed one.
    if (listed.length > 0) shared.keptFiles.clear();
    for (const path of listed) {
      shared.knownFiles.add(path);
      shared.keptFiles.add(path);
    }
    const settingsBytes = await readListed(SETTINGS_PATH, baked.ground.size > 0);
    shared.settingsText = textOf(settingsBytes);
    shared.settings = decodeSettings(settingsBytes);
    shared.waterMoves = new Map();
    await loadLayers();
    shared.chunks = baked.ground;
    shared.scatterEntities = baked.scatter;
    shared.waterEntities = baked.water;
    shared.rippleEntities = await readRipples();
    shared.grassEntities = baked.grass;
    shared.grassTriangles.clear();
    const ground = await ctx.scene.query(GROUND);
    shared.root = null;
    const common = {
      edges: shared.settings.edges,
      meshDetail: shared.settings.meshDetail,
      cellSize: shared.settings.cellSize,
      hasGround: ground.length > 0,
      generating: false,
      generatePicture: null,
      rampStart: null,
    };
    showSettings();
    void loadStamps();
    void removeRipples();
    if (shared.chunks.size === 0) {
      shared.field = null;
      shared.scatterCopies = new Map();
      drawLocks();
      shared.setState({ status: 'empty', ...common });
      showLists();
      summarize(layout);
      return;
    }
    const first = shared.chunks.values().next().value!;
    const transform = await ctx.scene.get<{ parent?: Entity }>(first.entity, TRANSFORM);
    shared.root = transform?.parent ?? null;
    const loaded = await loadField(layout);
    clampPaint(loaded.field, shared.settings.layers.length);
    // The ground in the files, before the edits not saved yet are made on it again: each one's
    // save then moves the water points from the ground it changed.
    const settled = bakeField(loaded.field, shared.settings).clone();
    const lost = [...shared.chunks.values()].map(c => c.parcel);
    if (shared.settings.water.length > 0 && lost.some(p => !loaded.field.isOwned(p))) {
      // Water may fill from a parcel the scene lost: find what it covered with that one there.
      const parcels = [...layout.parcels, ...lost.filter(p => !loaded.field.isOwned(p))];
      const whole = (await loadField({ base: layout.base, parcels })).field;
      clampPaint(whole, shared.settings.layers.length);
      moveDryPoints(shared, settled, bakeField(whole, shared.settings));
    }
    const copies: ScatterCopies = new Map();
    await Promise.all(
      layout.parcels.map(async parcel => {
        const bytes = await readListed(scatterPath(parcel));
        if (!bytes) return;
        try {
          copies.set(
            parcelKey(parcel),
            decodeScatter(bytes).filter(c => c.model < shared.settings.scatter.length),
          );
        } catch (e) {
          loaded.problems.push(
            `${parcelKey(parcel)}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }),
    );
    shared.chunkTriangles.clear();
    shared.settled = settled;
    shared.takeGround(loaded.field, copies);
    shared.setState({
      status: 'ready',
      ...common,
      error: loaded.problems.length
        ? `Some parcels could not be read: ${loaded.problems.join('; ')}`
        : null,
    });
    showLists();
    summarize(layout);
    drawLocks();
    shared.showAnalysis();
    void shared.tidyScatter();
  };

  /** Read the creators' stamp images not read yet; one that can't be read is skipped. */
  const loadStamps = async () => {
    for (const stamp of shared.settings.stamps) {
      if (shared.stampImages.has(stamp.id)) continue;
      const bytes = await ctx.files.read(stamp.src);
      if (!bytes) continue;
      try {
        shared.stampImages.set(stamp.id, await readHeightmap(bytes, stamp.src));
      } catch {
        // The Stamp tool says so when it is pressed.
      }
    }
  };

  /** Outline the locked area, or remove the outline when nothing is locked. */
  const drawLocks = () => {
    if (!ctx.surface) return;
    const lines = shared.field ? lockOutline(shared.field) : [];
    ctx.surface.setOverlay(
      'terrain:locks',
      lines.length > 0
        ? lines.map(points => ({ kind: 'polyline' as const, points, color: LOCK_COLOR }))
        : null,
    );
  };

  /**
   * Delete the baked files nothing shows. An edit deletes the ones it replaces itself; these are
   * left by earlier versions of the tool, by entities deleted in the scene tree and by edits too
   * large for one undo step. The editor skips it while an undo step could need one, so each
   * opening of the tool tries again.
   */
  const sweepOrphans = async () => {
    const referenced = new Set((await ctx.scene.query<GltfValue>(GLTF)).map(e => e.value.src));
    const files = await ctx.files.list(CHUNK_DIR);
    const orphans = files.filter(
      path => isBakedPath(path) && !referenced.has(path) && !shared.previewFiles.has(path),
    );
    if (orphans.length === 0) return;
    await ctx.files.removeUntracked(orphans);
    const left = new Set(await ctx.files.list(CHUNK_DIR));
    if (left.size > 0) shared.forgetFiles(orphans.filter(path => !left.has(path)));
  };

  Object.assign(shared, {
    readRipples,
    readBaked,
    bakedSignature,
    totalTriangles,
    totalScatterTriangles,
    scatterViews,
    showLists,
    countUseSoon,
    summarize,
    showSettings,
    loadField,
    loadOrFail,
    layerImage,
    loadLayers,
    takePendingTextures,
    load,
    drawLocks,
    sweepOrphans,
  } satisfies Partial<Shared>);
}
