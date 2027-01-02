import type { EcsEdit } from '../../types';
import { inSentence, t } from '../../../i18n';
import { parcelKey } from '../field';
import type { PaintLayer, ScatterModel } from '../codec';
import {
  DEFAULT_LAYER_EDGE,
  MAX_SCATTER_TILT,
  TERRAIN_DIR,
  encodeScatter,
  scatterPath,
} from '../codec';
import { dropModel } from '../scatter';
import { BUILTIN_TEXTURES } from '../layers';
import { biomeById } from '../biomes';
import type { BiomeId } from '../biomes';
import { canAddLayer, newLayerId } from '../layer-edits';
import { SETTINGS_PATH, encodeSettings } from '../codec';
import type { ScatterPatchKey } from './state';
import { MAX_SCATTER_MODELS, MODEL_FILE } from './state';
import type { Shared } from './shared';

/** The panel actions on scattered models and biomes. */
export function scatterActions(shared: Shared) {
  const { ctx } = shared;
  return {
    async listModels() {
      const paths = await ctx.files.list('assets');
      shared.setState({
        sceneModels: paths
          .filter(p => MODEL_FILE.test(p) && !p.startsWith(`${TERRAIN_DIR}/`))
          .sort(),
      });
      if (ctx.catalog) {
        try {
          shared.setState({ catalogModels: await ctx.catalog.models('nature') });
        } catch {
          shared.setState({ catalogModels: [] });
        }
      }
    },
    async addScatterModel(source: { src: string } | { catalogId: string }) {
      if (shared.settings.scatter.length >= MAX_SCATTER_MODELS) {
        throw new Error(
          t('A terrain scatters at most {MAX_SCATTER_MODELS} models', { MAX_SCATTER_MODELS }),
        );
      }
      let src: string;
      let name: string;
      if ('catalogId' in source) {
        if (!ctx.catalog) throw new Error(t('The asset catalog is not available here'));
        src = await ctx.catalog.importModel(source.catalogId);
        name =
          shared.state.catalogModels?.find(m => m.id === source.catalogId)?.name ??
          src.split('/').pop()!;
      } else {
        src = source.src;
        name = src.split('/').pop()!.replace(MODEL_FILE, '');
      }
      const existing = shared.settings.scatter.findIndex(m => m.src === src);
      // The brush then holds the model just added alone, so it paints what the card shows.
      if (existing >= 0) {
        shared.setState({ brush: { ...shared.state.brush, model: existing, mix: [] } });
        return;
      }
      const model = await shared.newScatterModel(src, name);
      shared.settings = { ...shared.settings, scatter: [...shared.settings.scatter, model] };
      await shared.commit({ files: { [SETTINGS_PATH]: encodeSettings(shared.settings) } });
      shared.setState({
        brush: { ...shared.state.brush, model: shared.settings.scatter.length - 1, mix: [] },
      });
      shared.showLists();
    },
    /**
     * Bring a biome's texture layer and models into the terrain, once, as one step; the
     * biome brush's strokes then only paint with them.
     */
    async prepareBiome(id: BiomeId) {
      const biome = biomeById(id);
      shared.setState({ brush: { ...shared.state.brush, biome: id } });
      if (shared.biomeSetup(id)?.complete) return;
      const texture = BUILTIN_TEXTURES.find(b => b.id === biome.texture)!;
      let next = shared.settings;
      const notes: string[] = [];
      if (!next.layers.some(l => l.texture === texture.texture)) {
        if (!canAddLayer(next.layers)) {
          throw new Error(
            t('This terrain has its most layers. Remove one to paint the {biome} biome.', {
              biome: inSentence(biome.label),
            }),
          );
        }
        const layer: PaintLayer = {
          id: newLayerId(next.layers),
          name: texture.name,
          texture: texture.texture,
          edge: DEFAULT_LAYER_EDGE,
        };
        next = { ...next, layers: [...next.layers, layer] };
      }
      if (ctx.catalog && !shared.state.catalogModels) {
        try {
          shared.setState({ catalogModels: await ctx.catalog.models('nature') });
        } catch {
          shared.setState({ catalogModels: [] });
        }
      }
      const scatter = [...next.scatter];
      for (const { name, scale } of biome.models) {
        if (scatter.some(m => m.name === name)) continue;
        const item = shared.state.catalogModels?.find(m => m.name === name);
        if (!item || !ctx.catalog) {
          notes.push(name);
          continue;
        }
        if (scatter.length >= MAX_SCATTER_MODELS) {
          notes.push(name);
          continue;
        }
        const src = await ctx.catalog.importModel(item.id);
        const existing = scatter.findIndex(m => m.src === src);
        if (existing >= 0) continue;
        const model = await shared.newScatterModel(src, name, scatter);
        scatter.push(scale ? { ...model, scaleMin: scale[0], scaleMax: scale[1] } : model);
      }
      next = { ...next, scatter };
      const layerId = next.layers.find(l => l.texture === texture.texture)!.id;
      if (biome.grass && next.grass.layers.length > 0 && !next.grass.layers.includes(layerId)) {
        next = { ...next, grass: { ...next.grass, layers: [...next.grass.layers, layerId] } };
      }
      shared.settings = next;
      await shared.loadLayers();
      await shared.commit({
        files: {
          ...shared.takePendingTextures(),
          [SETTINGS_PATH]: encodeSettings(shared.settings),
        },
      });
      shared.showLists();
      if (notes.length > 0) {
        const missing = { biome: inSentence(biome.label), models: notes.join(', ') };
        shared.setState({
          hint: ctx.catalog
            ? t(
                'The {biome} biome paints without {models}: the terrain has its most models or the asset packs lack them.',
                missing,
              )
            : t(
                'The {biome} biome paints without {models}: the asset packs are not available here.',
                missing,
              ),
        });
      }
    },
    async setScatterModel(index: number, patch: Partial<Pick<ScatterModel, ScatterPatchKey>>) {
      const model = shared.settings.scatter[index];
      if (!model) return;
      const next = { ...model, ...patch };
      next.scaleMax = Math.max(next.scaleMin, next.scaleMax);
      next.turnMax = Math.min(360, Math.max(0, next.turnMax));
      next.tiltMax = Math.min(MAX_SCATTER_TILT, Math.max(0, next.tiltMax));
      next.weight = Math.min(10, Math.max(0.1, next.weight));
      shared.settings = {
        ...shared.settings,
        scatter: shared.settings.scatter.map((m, i) => (i === index ? next : m)),
      };
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(shared.settings),
      };
      const ecs: EcsEdit[] = [];
      // Leaning changes how the placed copies stand, avoiding water which of them show;
      // density and scale change only the next ones.
      const restands =
        (patch.lean !== undefined && patch.lean !== model.lean) ||
        (patch.water !== undefined && patch.water !== model.water);
      if (restands && shared.field && shared.root !== null) {
        for (const parcel of shared.field.layout.parcels) {
          if (shared.scatterCopies.get(parcelKey(parcel))?.some(c => c.model === index)) {
            await shared.saveScatter(parcel, shared.root, files, ecs);
          }
        }
      }
      await shared.commit({ files, ecs });
      shared.showLists();
    },
    async removeScatterModel(index: number) {
      const model = shared.settings.scatter[index];
      if (!model || !shared.field) return;
      const ecs: EcsEdit[] = [];
      for (const [key, scattered] of shared.scatterEntities) {
        if (key.endsWith(`|${model.id}`)) {
          ecs.push({ op: 'removeEntity', entity: scattered.entity });
          shared.scatterEntities.delete(key);
        }
      }
      shared.settings = {
        ...shared.settings,
        scatter: shared.settings.scatter.filter((_, i) => i !== index),
      };
      const files: Record<string, Uint8Array> = {};
      for (const parcel of shared.changeGround(({ copies }) => dropModel(copies, index))) {
        files[scatterPath(parcel)] = encodeScatter(
          shared.scatterCopies.get(parcelKey(parcel)) ?? [],
        );
      }
      files[SETTINGS_PATH] = encodeSettings(shared.settings);
      await shared.commit({ files, ecs });
      const { model: picked, mix } = shared.state.brush;
      const kept = mix.filter(i => i !== index).map(i => (i > index ? i - 1 : i));
      shared.setState({
        brush: {
          ...shared.state.brush,
          // The brush keeps the same models; one ticked alone is no longer a mix.
          model: picked > index ? picked - 1 : picked === index ? (kept[0] ?? 0) : picked,
          mix: kept.length > 1 ? kept : [],
        },
      });
      shared.showLists();
    },
  } satisfies Partial<Shared['actions']>;
}
