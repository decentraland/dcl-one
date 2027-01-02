import type { EcsEdit } from '../../types';
import type { CellSize, EdgeSettings } from '../field';
import { t } from '../../../i18n';
import { TerrainField, parcelKey } from '../field';
import { fillHeight, raiseAll, setHeights } from '../brush';
import { chunkOrigin } from '../mesh';
import { bakeChunk, bakeField } from '../bake';
import type { MeshDetail, TerrainSettings, WaterBody, WaterStyle } from '../codec';
import { MAX_DEPTH_RANGE, SOURCE_DIR } from '../codec';
import { MAX_STAMP_SIDE, STAMP_PRESETS } from '../stamps';
import { exportHeightmap } from '../png-write';
import { readHeightmap } from '../heightmap';
import type { GenerateRecipe, Preset } from '../generate';
import { generate, heightPicture } from '../generate';
import { DEFAULT_DEPTH_RANGE, WATER_DEPTH_COLOURS, lowestPoint, spillLevel } from '../water';
import { clampPaint } from '../layer-edits';
import { followWater, moveDryPoints } from './water-points';
import { SETTINGS_PATH, encodeParcel, encodeSettings, quantizeParcels, sourcePath } from '../codec';
import type { TerrainMode, TerrainAction } from './state';
import { GLTF, TRANSFORM, LOCK, GROUND, freshId, chunkValue } from './state';
import type { Shared } from './shared';

/** The panel actions on the ground itself: creating, generating, sculpting settings, water, stamps and export. */
export function groundActions(shared: Shared) {
  const { ctx } = shared;
  /**
   * Whole-terrain edits first spread the terrain over parcels the scene gained since it was
   * made (as Fit to the parcels does), so what they shape is what they save.
   */
  const fitFirst = async () => {
    if (shared.state.layoutChanged && shared.field) await shared.actions.sync();
  };
  /** Shapes `field` (and paints it, when the recipe does) as `recipe` makes it. */
  const applyRecipe = (recipe: GenerateRecipe, field: TerrainField) => {
    const made = generate(field, recipe);
    setHeights(field, made.heights);
    if (made.paint) {
      field.paint.set(made.paint);
      clampPaint(field, shared.settings.layers.length);
    }
  };
  return {
    async create(replaceGround: boolean, preset?: Preset) {
      const layout = await ctx.scene.layout();
      shared.field = new TerrainField(layout, shared.settings.edges, shared.settings.cellSize);
      const water: WaterBody[] = [];
      shared.waterMoves = new Map();
      if (preset && preset !== 'flat') {
        const made = generate(shared.field, {
          kind: 'preset',
          preset,
          seed: Math.floor(shared.random() * 1e6),
        });
        setHeights(shared.field, made.heights);
        if (made.paint) shared.field.paint.set(made.paint);
        clampPaint(shared.field, shared.settings.layers.length);
        quantizeParcels(shared.field, layout.parcels);
        const middle = {
          x: (shared.field.xOf(0) + shared.field.xOf(shared.field.columns - 1)) / 2,
          z: (shared.field.zOf(0) + shared.field.zOf(shared.field.rows - 1)) / 2,
        };
        const level = preset === 'valley' ? spillLevel(shared.field, middle.x, middle.z) : null;
        if (level !== null) {
          water.push({
            id: 'pond',
            ...middle,
            level: Math.round(level * 100) / 100,
            style: 'lake',
          });
        }
        // The island's sea, flooding from the lowest ground around it.
        const shore = made.sea !== undefined ? lowestPoint(shared.field) : null;
        if (made.sea !== undefined && shore) {
          // Coloured by depth, so the shallows by the shore show lighter than the open sea.
          water.push({
            id: 'sea',
            ...shore,
            level: Math.round(made.sea * 100) / 100,
            style: 'tropical',
            shallow: [...WATER_DEPTH_COLOURS.tropical.shallow],
            deep: [...WATER_DEPTH_COLOURS.tropical.deep],
            depthRange: DEFAULT_DEPTH_RANGE,
          });
        }
      }
      shared.settings = { ...shared.settings, water, scatter: shared.settings.scatter };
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
        [SETTINGS_PATH]: encodeSettings(shared.settings),
        ...shared.takePendingTextures(),
      };
      for (const parcel of layout.parcels) {
        const baked = bakeChunk(shared.field, parcel, shared.settings);
        const origin = chunkOrigin(shared.field, parcel);
        files[sourcePath(parcel)] = encodeParcel(shared.field, parcel);
        files[baked.path] = baked.bytes;
        ecs.push({
          op: 'createEntity',
          ref: `chunk:${parcelKey(parcel)}`,
          // untranslated: names an entity of the scene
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
      await shared.saveWater(water, { ref: 'root' }, files, ecs);
      await shared.commit({ files, ecs });
      await shared.load();
      if (shared.modelPreview()) shared.watchSavedModels(shared.chunks.keys());
    },
    async remove() {
      if (shared.root === null) return;
      await shared.commit({ ecs: [{ op: 'removeEntity', entity: shared.root }] });
      await shared.load();
    },
    async sync(shape?: (field: TerrainField) => void) {
      if (!shared.field || shared.root === null) return;
      const layout = await ctx.scene.layout();
      // Read from the files: the load after the save makes the edits still queued again.
      const loaded = await shared.loadField(layout);
      const next = loaded.field;
      shape?.(next);
      quantizeParcels(next, layout.parcels);
      const ground = bakeField(next, shared.settings);
      if (shared.settled) moveDryPoints(shared, ground, shared.settled);
      const ecs: EcsEdit[] = [];
      const files: Record<string, Uint8Array> = shared.takePendingTextures();
      const wanted = new Set(layout.parcels.map(parcelKey));
      for (const [key, chunk] of shared.chunks) {
        if (!wanted.has(key)) ecs.push({ op: 'removeEntity', entity: chunk.entity });
      }
      for (const [key, scattered] of shared.scatterEntities) {
        if (!wanted.has(key.split('|')[0]))
          ecs.push({ op: 'removeEntity', entity: scattered.entity });
      }
      for (const [key, grown] of shared.grassEntities) {
        if (!wanted.has(key)) ecs.push({ op: 'removeEntity', entity: grown.entity });
      }
      for (const parcel of layout.parcels) {
        const key = parcelKey(parcel);
        const baked = bakeChunk(next, parcel, shared.settings);
        files[sourcePath(parcel)] = encodeParcel(next, parcel);
        files[baked.path] = baked.bytes;
        const existing = shared.chunks.get(key);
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
            // untranslated: names an entity of the scene
            name: `Terrain ${parcel.x},${parcel.y}`,
            parent: shared.root,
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
      // Open water reaches the scene's new border.
      await shared.saveWater(shared.settings.water, shared.root, files, ecs, ground);
      await shared.commit({ files, ecs });
      await shared.load();
      if (shared.modelPreview()) shared.watchSavedModels(shared.chunks.keys());
    },
    async setEdges(edges: EdgeSettings) {
      shared.settings = { ...shared.settings, edges };
      if (shared.field) shared.changeGround(({ field }) => field.setEdges(edges));
      shared.touchAll();
      shared.setState({ edges });
      await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
    },
    async setMeshDetail(detail: MeshDetail) {
      if (detail === shared.settings.meshDetail) return;
      shared.settings = { ...shared.settings, meshDetail: detail };
      shared.setState({ meshDetail: detail });
      if (!shared.field) {
        await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
        return;
      }
      const saved = await shared.saveParcels(shared.field.layout.parcels);
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
      shared.summarize(await ctx.scene.layout());
    },
    async fill(height: number) {
      await fitFirst();
      if (!shared.field) return;
      const parcels = shared
        .changeGround(({ field }) => fillHeight(field, height))
        .filter(p => shared.chunks.has(parcelKey(p)));
      shared.touch(parcels);
      if (!shared.modelPreview()) shared.drawPreview(parcels);
      await shared.commit(await shared.saveParcels(parcels));
      if (!shared.modelPreview()) shared.handOver(parcels);
    },
    setMode(mode: TerrainMode) {
      if (mode === shared.state.mode) return;
      shared.endStroke();
      shared.adjust = null;
      shared.setState({ mode, rampStart: null, hint: null, adjusting: null });
      shared.drawCursor();
    },
    async previewGenerate(recipe: GenerateRecipe) {
      // A preview saves nothing, so Cancel leaves the scene as it was: a terrain the scene's
      // parcels outgrew is spread over them when the preview is applied.
      if (!shared.field) return;
      shared.generateBackup ??= {
        heights: shared.field.heights.slice(),
        paint: shared.field.paint.slice(),
        recipe,
      };
      shared.generateBackup.recipe = recipe;
      const { heights, paint } = shared.generateBackup;
      shared.changeGround(({ field }) => {
        field.heights.set(heights);
        field.paint.set(paint);
        applyRecipe(recipe, field);
      });
      shared.touchAll();
      shared.hideForGenerate(true);
      shared.setState({
        generating: true,
        generatePicture:
          recipe.kind === 'heightmap' ? heightPicture(shared.field, recipe.low, recipe.high) : null,
      });
      const parcels = shared.field.layout.parcels.filter(p => shared.chunks.has(parcelKey(p)));
      if (shared.modelPreview()) shared.queueModelPreview(parcels);
      else shared.drawPreview(parcels);
    },
    async applyGenerate() {
      if (!shared.field || !shared.generateBackup) return;
      const { recipe, heights, paint } = shared.generateBackup;
      shared.generateBackup = null;
      const synced = shared.state.layoutChanged;
      if (synced) {
        // One undo step: the terrain spread over the scene's parcels and generated there, saved
        // and loaded once, so the old terrain never shows in between.
        shared.changeGround(({ field }) => {
          field.heights.set(heights);
          field.paint.set(paint);
        });
        shared.touchAll();
        await shared.actions.sync(field => applyRecipe(recipe, field));
        if (!shared.field) return;
      }
      const parcels = shared.field.layout.parcels.filter(p => shared.chunks.has(parcelKey(p)));
      if (!synced) await shared.commit(await shared.saveParcels(parcels));
      if (shared.modelPreview()) shared.modelDirty.clear();
      shared.hideForGenerate(false);
      shared.setState({ generating: false, generatePicture: null });
      if (shared.modelPreview()) await shared.endModelPreview();
      else shared.handOver(parcels);
      shared.showLists();
    },
    async cancelGenerate() {
      if (!shared.field || !shared.generateBackup) return;
      const { heights, paint } = shared.generateBackup;
      shared.changeGround(({ field }) => {
        field.heights.set(heights);
        field.paint.set(paint);
      });
      shared.touchAll();
      shared.generateBackup = null;
      shared.hideForGenerate(false);
      shared.setState({ generating: false, generatePicture: null });
      if (shared.modelPreview()) await shared.endModelPreview();
      else shared.clearPreviews();
    },
    async raiseBase(amount: number, moveItems: boolean) {
      if (!shared.field || shared.root === null || amount === 0) return;
      const waterWas = followWater(shared);
      const parcels = shared.changeGround(({ field }) => raiseAll(field, amount));
      shared.touch(parcels);
      shared.settings = {
        ...shared.settings,
        water: shared.settings.water.map(w => ({
          ...w,
          level: Math.min(shared.field!.maxHeight, Math.max(0, w.level + amount)),
        })),
      };
      const saved = await shared.saveParcels(parcels, { waterWas });
      saved.files[SETTINGS_PATH] = encodeSettings(shared.settings);
      if (moveItems) {
        type TransformValue = { position: { x: number; y: number; z: number }; parent?: number };
        for (const { entity, value } of await ctx.scene.query<TransformValue>(TRANSFORM)) {
          // Items standing in the scene itself; the terrain's own entities move with it.
          if (entity === shared.root || (value.parent !== undefined && value.parent !== 0))
            continue;
          saved.ecs.push({
            op: 'put',
            entity,
            component: TRANSFORM,
            value: { ...value, position: { ...value.position, y: value.position.y + amount } },
          });
        }
      }
      if (!shared.modelPreview()) shared.drawPreview(parcels);
      await shared.commit(saved);
      if (!shared.modelPreview()) shared.handOver(parcels);
      shared.showLists();
      shared.summarize(await ctx.scene.layout());
    },
    async setCellSize(cellSize: CellSize) {
      if (cellSize === shared.settings.cellSize) return;
      shared.settings = { ...shared.settings, cellSize };
      shared.setState({ cellSize });
      if (!shared.field) {
        await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
        return;
      }
      shared.changeGround(ground => {
        const next = new TerrainField(ground.field.layout, shared.settings.edges, cellSize);
        next.resampleFrom(ground.field);
        ground.field = next;
      });
      shared.chunkTriangles.clear();
      const saved = await shared.saveParcels(shared.field.layout.parcels);
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
      shared.summarize(await ctx.scene.layout());
    },
    async setWater(
      id: string,
      level?: number,
      style?: WaterStyle,
      depth?: Extract<TerrainAction, { type: 'setWater' }>['depth'],
    ) {
      if (!shared.field || shared.root === null) return;
      const body = shared.settings.water.find(w => w.id === id);
      if (!body) return;
      const next: WaterBody = {
        ...body,
        level:
          level === undefined
            ? body.level
            : Math.round(Math.min(shared.field.maxHeight, Math.max(0, level)) * 100) / 100,
        style: style ?? body.style,
      };
      // A new style brings its own depth colours; the old style's would make it look the same.
      if (style && style !== body.style && next.shallow && next.deep && depth === undefined) {
        next.shallow = [...WATER_DEPTH_COLOURS[style].shallow];
        next.deep = [...WATER_DEPTH_COLOURS[style].deep];
      }
      if (depth === null) {
        delete next.shallow;
        delete next.deep;
        delete next.depthRange;
      } else if (depth) {
        next.shallow = depth.shallow;
        next.deep = depth.deep;
        next.depthRange =
          Math.round(Math.min(MAX_DEPTH_RANGE, Math.max(0.1, depth.range)) * 10) / 10;
      }
      if (JSON.stringify(next) === JSON.stringify(body)) return;
      shared.settings = {
        ...shared.settings,
        water: shared.settings.water.map(w => (w.id === id ? next : w)),
      };
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(shared.settings),
      };
      const ecs: EcsEdit[] = [];
      await shared.saveWater([next], shared.root, files, ecs);
      if (next.level !== body.level) await shared.saveAroundWater([body, next], files, ecs);
      await shared.commit({ files, ecs });
      shared.showLists();
    },
    async removeWater(id: string) {
      const body = shared.settings.water.find(w => w.id === id);
      if (!body) return;
      shared.settings = {
        ...shared.settings,
        water: shared.settings.water.filter(w => w.id !== id),
      };
      const ecs: EcsEdit[] = [];
      const existing = shared.waterEntities.get(id);
      if (existing) {
        ecs.push({ op: 'removeEntity', entity: existing.entity });
        shared.waterEntities.delete(id);
      }
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(shared.settings),
      };
      // Water that lay under this one shows again.
      if (shared.root !== null) await shared.saveWater([], shared.root, files, ecs);
      await shared.saveAroundWater([body], files, ecs);
      await shared.commit({ files, ecs });
      shared.showLists();
    },
    /** Save new settings and bake every parcel again with them, as one undo step. */
    async rebakeAll(next: TerrainSettings) {
      shared.settings = next;
      shared.showSettings();
      if (!shared.field) {
        await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
        return;
      }
      const saved = await shared.saveParcels(shared.field.layout.parcels);
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
      await shared.loadLayers();
      shared.summarize(await ctx.scene.layout());
      shared.showAnalysis();
    },
    async addStamp(name: string, bytes: Uint8Array) {
      const image = await readHeightmap(bytes, name);
      if (image.width > MAX_STAMP_SIDE || image.height > MAX_STAMP_SIDE) {
        throw new Error(
          t('A stamp image is at most {MAX_STAMP_SIDE} pixels a side.', { MAX_STAMP_SIDE }),
        );
      }
      const id = freshId(name, [
        ...STAMP_PRESETS.map(p => p.id),
        ...shared.settings.stamps.map(st => st.id),
      ]);
      const extension = /\.jpe?g$/i.test(name) ? 'jpg' : 'png';
      const src = `${SOURCE_DIR}/stamps/${id}.${extension}`;
      shared.stampImages.set(id, image);
      shared.settings = {
        ...shared.settings,
        stamps: [...shared.settings.stamps, { id, name: name.replace(/\.[a-z0-9]+$/i, ''), src }],
      };
      await shared.commit({
        files: { [src]: bytes, [SETTINGS_PATH]: encodeSettings(shared.settings) },
      });
      shared.showSettings();
      shared.setState({ brush: { ...shared.state.brush, kind: 'stamp', stamp: id } });
    },
    async removeStamp(id: string) {
      if (!shared.settings.stamps.some(st => st.id === id)) return;
      // The image stays in the source folder, so an undo finds it again.
      shared.settings = {
        ...shared.settings,
        stamps: shared.settings.stamps.filter(st => st.id !== id),
      };
      await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
      shared.showSettings();
      if (shared.state.brush.stamp === id)
        shared.setState({ brush: { ...shared.state.brush, stamp: 'hill' } });
    },
    async exportHeightmap() {
      if (!shared.field) return;
      const { bytes, high } = await exportHeightmap(shared.field);
      // A copy beside the terrain's sources, in case the editor can't offer a download.
      const path = `${SOURCE_DIR}/heightmap.png`;
      await ctx.files.writeUntracked({ [path]: bytes });
      if (typeof document !== 'undefined') {
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'heightmap.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
      shared.setState({
        hint: t('Exported heightmap.png: black is 0 m, white {high} m. A copy is in {path}.', {
          high,
          path,
        }),
      });
    },
  } satisfies Partial<Shared['actions']>;
}
