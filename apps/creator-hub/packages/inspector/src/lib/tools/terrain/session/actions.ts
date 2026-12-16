import { BUILTIN_TEXTURES } from '../layers';
import { biomeById } from '../biomes';
import type { BiomeId } from '../biomes';
import type { Shared } from './shared';
import { groundActions } from './ground-actions';
import { layerActions } from './layer-actions';
import { scatterActions } from './scatter-actions';

/** The terrain session's panel actions, and what they share. */
export function installActions(shared: Shared): void {
  /**
   * What a biome stroke paints with, from the terrain as it is: the biome's layer, the
   * models of it the terrain has with the biome's weights, and whether it grows grass.
   * Null until its layer is there; `complete` once every model is too.
   */
  const biomeSetup = (id: BiomeId) => {
    const biome = biomeById(id);
    const texture = BUILTIN_TEXTURES.find(b => b.id === biome.texture);
    const layer = shared.settings.layers.findIndex(l => l.texture === texture?.texture);
    if (layer < 0) return null;
    const picks = biome.models
      .map(({ name, weight, scale }) => ({
        index: shared.settings.scatter.findIndex(m => m.name === name),
        weight,
        scale,
      }))
      .filter(p => p.index >= 0);
    return { layer, picks, grass: biome.grass, complete: picks.length === biome.models.length };
  };

  shared.actions = {
    ...groundActions(shared),
    ...layerActions(shared),
    ...scatterActions(shared),
  };

  /**
   * A layer edit changes the settings and paint in memory before it saves them; if it
   * fails, read them back from the scene and keep the error for the panel.
   */
  const layerEdit = (edit: () => Promise<void>) => async () => {
    try {
      await edit();
    } catch (e) {
      await shared.loadOrFail();
      throw e;
    }
  };

  Object.assign(shared, { biomeSetup, layerEdit } satisfies Partial<Shared>);
}
