import type { GrassSettings, PaintLayer, TerrainSettings } from '../codec';
import { t } from '../../../i18n';
import {
  DEFAULT_LAYER_EDGE,
  MAX_COVER_DEPTH,
  MAX_GRASS_BUDGET,
  MAX_HOLE_WALL,
  MAX_LAYER_EDGE,
  MAX_RULE_HEIGHT,
} from '../codec';
import type { GreyImage } from '../generate';
import { paintFromImage } from '../generate';
import { BUILTIN_TEXTURES, COVER_PRESETS, STARTER_LAYERS } from '../layers';
import {
  canAddLayer,
  canRemoveLayer,
  cleanLayerName,
  newLayerId,
  parcelsUsingLayer,
  removePaintLayer,
} from '../layer-edits';
import { SETTINGS_PATH, encodeSettings } from '../codec';
import type { LayerPatch, LayerImage, LayerTexture } from './state';
import { IMAGE_FILE } from './state';
import type { Shared } from './shared';

/** The panel actions on paint layers, their textures and looks, and grass. */
export function layerActions(shared: Shared) {
  const { ctx } = shared;
  return {
    async listImages() {
      const paths = await ctx.files.list('assets');
      shared.setState({ sceneImages: paths.filter(p => IMAGE_FILE.test(p)).sort() });
    },
    async setLayerTexture(index: number, image: LayerImage) {
      const layer = shared.settings.layers[index];
      if (!shared.field || !layer) return;
      const { texture, bytes } = await shared.layerImage(layer.id, image);
      if (texture === layer.texture) return;
      shared.settings = {
        ...shared.settings,
        layers: shared.settings.layers.map((l, i) => (i === index ? { ...l, texture } : l)),
      };
      if (bytes) shared.pendingTextures[texture] = bytes;
      await shared.loadLayers();
      const saved = await shared.saveParcels(parcelsUsingLayer(shared.field, index));
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
    },
    async renameLayer(index: number, name: string) {
      const clean = cleanLayerName(name);
      const layer = shared.settings.layers[index];
      if (!layer || clean === null || clean === layer.name) return;
      shared.settings = {
        ...shared.settings,
        layers: shared.settings.layers.map((l, i) => (i === index ? { ...l, name: clean } : l)),
      };
      await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
      await shared.loadLayers();
    },
    async addLayer(choice?: LayerTexture) {
      if (!canAddLayer(shared.settings.layers)) return;
      const id = newLayerId(shared.settings.layers);
      let texture: string;
      // untranslated: a name the scene keeps
      let name = `Layer ${shared.settings.layers.length + 1}`;
      if (choice && !('builtin' in choice)) {
        const image = await shared.layerImage(id, choice);
        texture = image.texture;
        if (image.bytes) shared.pendingTextures[texture] = image.bytes;
        name = cleanLayerName(image.name.replace(/\.[^.]+$/, '')) ?? name;
      } else {
        // The texture asked for, or a starter texture no layer shows yet.
        const builtin = choice
          ? BUILTIN_TEXTURES.find(b => b.id === choice.builtin)
          : STARTER_LAYERS.find(s => !shared.settings.layers.some(l => l.texture === s.texture));
        const starter = builtin ?? STARTER_LAYERS[0];
        texture = starter.texture;
        if (choice) name = starter.name;
      }
      const added: PaintLayer = { id, name, texture, edge: DEFAULT_LAYER_EDGE };
      shared.settings = { ...shared.settings, layers: [...shared.settings.layers, added] };
      await shared.loadLayers();
      await shared.commit({
        files: {
          ...shared.takePendingTextures(),
          [SETTINGS_PATH]: encodeSettings(shared.settings),
        },
      });
      shared.setState({
        brush: { ...shared.state.brush, layer: shared.settings.layers.length - 1 },
      });
    },
    async removeLayer(index: number) {
      if (
        !shared.field ||
        !shared.settings.layers[index] ||
        !canRemoveLayer(shared.settings.layers)
      )
        return;
      shared.settings = {
        ...shared.settings,
        layers: shared.settings.layers.filter((_, i) => i !== index),
      };
      shared.touchAll();
      const saved = await shared.saveParcels(
        shared.changeGround(({ field }) => removePaintLayer(field, index)),
      );
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
      const layer = shared.state.brush.layer;
      await shared.loadLayers();
      shared.setState({
        brush: {
          ...shared.state.brush,
          layer: layer > index ? layer - 1 : Math.min(layer, shared.settings.layers.length - 1),
        },
      });
    },
    async setLayerEdge(index: number, edge: number) {
      const layer = shared.settings.layers[index];
      if (!shared.field || !layer) return;
      const clean = Math.round(Math.min(MAX_LAYER_EDGE, Math.max(0, edge)) * 100) / 100;
      if (clean === layer.edge) return;
      shared.settings = {
        ...shared.settings,
        layers: shared.settings.layers.map((l, i) => (i === index ? { ...l, edge: clean } : l)),
      };
      shared.setState({
        layers: shared.state.layers.map((l, i) => (i === index ? { ...l, edge: clean } : l)),
      });
      // The border reaches the neighbours of the layer's cells, so any parcel may change.
      const saved = await shared.saveParcels(shared.field.layout.parcels);
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
    },
    async setLayer(index: number, patch: LayerPatch) {
      const layer = shared.settings.layers[index];
      if (!layer) return;
      const next: PaintLayer = { ...layer };
      if (patch.rule === null) delete next.rule;
      else if (patch.rule) {
        const clamp = (v: number, hi: number) =>
          Math.round(Math.min(hi, Math.max(0, v)) * 100) / 100;
        const rule = {
          slopeMin: clamp(patch.rule.slopeMin, 90),
          slopeMax: clamp(patch.rule.slopeMax, 90),
          heightMin: clamp(patch.rule.heightMin, MAX_RULE_HEIGHT),
          heightMax: clamp(patch.rule.heightMax, MAX_RULE_HEIGHT),
        };
        rule.slopeMax = Math.max(rule.slopeMin, rule.slopeMax);
        rule.heightMax = Math.max(rule.heightMin, rule.heightMax);
        next.rule = rule;
      }
      if (patch.color === null) delete next.color;
      else if (patch.color)
        next.color = patch.color.map(c => Math.min(1, Math.max(0, c))) as [number, number, number];
      if (patch.roughness === null) delete next.roughness;
      else if (patch.roughness !== undefined)
        next.roughness = Math.min(1, Math.max(0, patch.roughness));
      if (patch.cover === null) delete next.cover;
      else if (patch.cover) {
        next.cover = {
          depth: Math.min(MAX_COVER_DEPTH, Math.max(0, patch.cover.depth)),
          maxSlope: Math.min(90, Math.max(0, patch.cover.maxSlope)),
        };
      }
      if (JSON.stringify(next) === JSON.stringify(layer)) return;
      await shared.actions.rebakeAll({
        ...shared.settings,
        layers: shared.settings.layers.map((l, i) => (i === index ? next : l)),
      });
    },
    async addWetCopy(index: number) {
      const layer = shared.settings.layers[index];
      if (!layer || !canAddLayer(shared.settings.layers)) return;
      const color = layer.color ?? [1, 1, 1];
      const wet: PaintLayer = {
        id: newLayerId(shared.settings.layers),
        // untranslated: saved in terrain.json
        name: cleanLayerName(`${layer.name} wet`) ?? 'Wet',
        texture: layer.texture,
        edge: layer.edge,
        color: color.map(c => Math.round(c * 0.55 * 100) / 100) as [number, number, number],
        roughness: 0.3,
      };
      shared.settings = { ...shared.settings, layers: [...shared.settings.layers, wet] };
      await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
      await shared.loadLayers();
      shared.setState({
        brush: {
          ...shared.state.brush,
          paintMode: 'texture',
          layer: shared.settings.layers.length - 1,
        },
      });
    },
    /**
     * Turn a layer into one of the cover presets (its texture, depth and slope), or take
     * its cover away, in one rebake: one undo step.
     */
    async setLayerCover(index: number, presetId: string | null) {
      const layer = shared.settings.layers[index];
      if (!layer) return;
      const next: PaintLayer = { ...layer };
      if (presetId === null) {
        delete next.cover;
      } else {
        const preset = COVER_PRESETS.find(p => p.id === presetId);
        if (!preset) return;
        const wasPreset = COVER_PRESETS.find(p => p.texture === layer.texture);
        next.cover = { ...preset.cover };
        next.texture = preset.texture;
        if (!layer.rule || wasPreset) next.rule = { ...preset.rule };
        if (!wasPreset || layer.name === wasPreset.name) next.name = preset.name;
      }
      if (JSON.stringify(next) === JSON.stringify(layer)) return;
      shared.settings = {
        ...shared.settings,
        layers: shared.settings.layers.map((l, i) => (i === index ? next : l)),
      };
      await shared.loadLayers(); // reads the preset's texture for the bake to write
      await shared.actions.rebakeAll(shared.settings);
    },
    /** Paint a layer wherever a greyscale image is light enough: one undo step. */
    async paintLayerFromImage(
      index: number,
      image: GreyImage,
      fit: 'stretch' | 'crop',
      threshold: number,
    ) {
      if (!shared.field || !shared.settings.layers[index]) return;
      const changed = shared.changeGround(({ field }) =>
        paintFromImage(field, index, {
          image,
          fit,
          threshold: Math.min(1, Math.max(0, threshold)),
        }),
      );
      if (changed.length === 0) {
        shared.setState({ hint: t('No ground was light enough in the image to paint.') });
        return;
      }
      shared.touchAll();
      const saved = await shared.saveParcels(changed);
      await shared.commit({ files: saved.files, ecs: saved.ecs });
      shared.showAnalysis();
    },
    async addCoverLayer(presetId: string) {
      const preset = COVER_PRESETS.find(p => p.id === presetId);
      if (!preset || !canAddLayer(shared.settings.layers)) return;
      const added: PaintLayer = {
        id: newLayerId(shared.settings.layers),
        name: preset.name,
        texture: preset.texture,
        edge: DEFAULT_LAYER_EDGE,
        rule: preset.rule,
        cover: preset.cover,
      };
      shared.settings = { ...shared.settings, layers: [...shared.settings.layers, added] };
      await shared.loadLayers(); // reads the preset's texture for the bake to write
      await shared.actions.rebakeAll(shared.settings);
    },
    async setLook(
      patch: Partial<
        Pick<TerrainSettings, 'variation' | 'cliffProjection' | 'breakUpRepeats' | 'holeWall'>
      >,
    ) {
      const next = { ...shared.settings, ...patch };
      next.holeWall = Math.round(Math.min(MAX_HOLE_WALL, Math.max(0, next.holeWall)) * 10) / 10;
      next.variation = {
        strength: Math.min(1, Math.max(0, next.variation.strength)),
        size: Math.min(64, Math.max(4, next.variation.size)),
      };
      if (
        next.holeWall === shared.settings.holeWall &&
        next.cliffProjection === shared.settings.cliffProjection &&
        next.breakUpRepeats === shared.settings.breakUpRepeats &&
        next.variation.strength === shared.settings.variation.strength &&
        next.variation.size === shared.settings.variation.size
      )
        return;
      await shared.actions.rebakeAll(next);
    },
    async setGrass(patch: Partial<GrassSettings>) {
      const grass = { ...shared.settings.grass, ...patch };
      grass.budget = Math.round(Math.min(MAX_GRASS_BUDGET, Math.max(0, grass.budget)));
      grass.height = Math.round(Math.min(2, Math.max(0.1, grass.height)) * 100) / 100;
      grass.layers = grass.layers.filter(id => shared.settings.layers.some(l => l.id === id));
      if (grass.layerColors) {
        const kept = Object.entries(grass.layerColors).filter(([id]) =>
          shared.settings.layers.some(l => l.id === id),
        );
        if (kept.length) grass.layerColors = Object.fromEntries(kept);
        else delete grass.layerColors;
      }
      if (JSON.stringify(grass) === JSON.stringify(shared.settings.grass)) return;
      shared.settings = { ...shared.settings, grass };
      shared.showSettings();
      if (!shared.field) {
        await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
        return;
      }
      const saved = await shared.saveParcels(shared.field.layout.parcels, {
        ground: false,
        water: false,
        scatter: false,
      });
      await shared.commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(shared.settings) },
        ecs: saved.ecs,
      });
    },
  } satisfies Partial<Shared['actions']>;
}
