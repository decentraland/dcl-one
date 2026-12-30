import React from 'react';

import { inSentence, t } from '../../../lib/i18n';
import { BIOMES, biomeById } from '../../../lib/tools/terrain/biomes';
import type { Biome } from '../../../lib/tools/terrain/biomes';
import { BUILTIN_TEXTURES } from '../../../lib/tools/terrain/layers';
import type { TerrainState } from '../../../lib/tools/terrain/session';
import type { Props } from './controls';
import { BrushSliders, CardBody } from './cards';
import type { CardProps } from './cards';
import { usePreview } from '../shared/preview';
import { BIOME_ART } from './pictures';

import styles from '../shared/Overlay.module.css';

/** A patch of ground the biome brush painted. */
const BiomeArt: React.FC<{ biome: Biome; big?: boolean }> = ({ biome, big }) => (
  <img
    src={BIOME_ART[biome.id]}
    alt=""
    draggable={false}
    className={big ? styles.previewImage : styles.biomeArt}
  />
);

/** Whether the terrain has the biome's layer and every one of its models yet. */
const ready = (state: TerrainState, biome: Biome) => {
  const texture = BUILTIN_TEXTURES.find(t => t.id === biome.texture);
  return (
    !!texture &&
    state.layers.some(l => l.texture === texture.texture) &&
    biome.models.every(m => state.scatter.some(s => s.name === m.name))
  );
};

export const BiomeCard: React.FC<CardProps> = ({ state, perform, busy, more }) => {
  const hover = usePreview();
  const current = biomeById(state.brush.biome);
  return (
    <>
      <div
        className={styles.biomes}
        role="radiogroup"
        aria-label={t('Biome')}
      >
        {BIOMES.map((biome, i) => (
          <button
            key={biome.id}
            type="button"
            role="radio"
            aria-checked={state.brush.biome === biome.id}
            className={styles.biomeTile}
            disabled={busy}
            onClick={() => void perform({ type: 'prepareBiome', biome: biome.id })}
            {...hover({
              id: `biome-${biome.id}`,
              art: (
                <BiomeArt
                  biome={biome}
                  big
                />
              ),
              line: biome.line,
            })}
          >
            <BiomeArt biome={biome} />
            <span>{biome.label}</span>
            <kbd className={styles.key}>{i + 1}</kbd>
          </button>
        ))}
      </div>
      <CardBody more={more}>
        <p
          className={styles.status}
          aria-live="polite"
        >
          {ready(state, current)
            ? t('{line}. Shift clears its plants', { line: current.line })
            : t("The first stroke adds {label}'s texture and models to the scene", {
                label: inSentence(current.label),
              })}
        </p>
        <BrushSliders
          state={state}
          perform={perform}
        />
      </CardBody>
    </>
  );
};

/** What each biome paints with, and where to tune it. */
export const BiomeMore: React.FC<Props & { busy: boolean }> = ({ state }) => {
  const biome = biomeById(state.brush.biome);
  const texture = BUILTIN_TEXTURES.find(({ id }) => id === biome.texture);
  const painted = { biome: biome.label, texture: texture ? t(texture.name) : biome.texture };
  return (
    <div className={styles.biomeMore}>
      <p className={styles.status}>
        {biome.grass
          ? t('{biome} paints {texture} with grass, and scatters:', painted)
          : t('{biome} paints {texture}, and scatters:', painted)}
      </p>
      <ul className={styles.biomeList}>
        {biome.models.map(m => (
          <li key={m.name}>
            <span>{m.name}</span>
            <span>×{m.weight}</span>
          </li>
        ))}
      </ul>
      <p className={styles.status}>
        {t(
          "A heavier model is picked more often. Each model's size, spacing and lean are in Scatter's settings; the texture's rules are in Paint's.",
        )}
      </p>
    </div>
  );
};
