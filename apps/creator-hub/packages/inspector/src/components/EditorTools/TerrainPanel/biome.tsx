import React, { useEffect, useRef } from 'react';

import { BIOMES, biomeById } from '../../../lib/tools/terrain/biomes';
import type { Biome } from '../../../lib/tools/terrain/biomes';
import { BUILTIN_TEXTURES } from '../../../lib/tools/terrain/layers';
import type { TerrainState } from '../../../lib/tools/terrain/session';
import type { Props } from './controls';
import { BrushSliders } from './cards';
import { usePreview } from './preview';

import styles from './Overlay.module.css';

type CardProps = Props & { busy: boolean; openMore(): void };

/** The biome's ground with a few of its models standing on it. */
const BiomeArt: React.FC<{ biome: Biome; state: TerrainState; big?: boolean }> = ({
  biome,
  state,
  big,
}) => {
  const texture = BUILTIN_TEXTURES.find(t => t.id === biome.texture);
  const thumbs = biome.models
    .map(m => state.catalogModels?.find(c => c.name === m.name)?.thumbnail)
    .filter((t): t is string => !!t)
    .slice(0, 3);
  return (
    <span
      className={big ? styles.previewSwatch : styles.biomeArt}
      style={{ backgroundImage: texture ? `url("${texture.url}")` : undefined }}
    >
      {thumbs.map(src => (
        <img
          key={src}
          src={src}
          alt=""
          draggable={false}
        />
      ))}
    </span>
  );
};

/** Whether the terrain has the biome's layer and every one of its models yet. */
const ready = (state: TerrainState, biome: Biome) => {
  const texture = BUILTIN_TEXTURES.find(t => t.id === biome.texture);
  return (
    !!texture &&
    state.layers.some(l => l.texture === texture.texture) &&
    biome.models.every(m => state.scatter.some(s => s.name === m.name))
  );
};

export const BiomeCard: React.FC<CardProps> = ({ state, perform, busy }) => {
  const hover = usePreview();
  const performRef = useRef(perform);
  performRef.current = perform;
  // The asset packs' pictures, for the biomes' models.
  useEffect(() => {
    void performRef.current({ type: 'listModels' });
  }, []);
  const current = biomeById(state.brush.biome);
  return (
    <>
      <div
        className={styles.biomes}
        role="radiogroup"
        aria-label="Biome"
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
                  state={state}
                  big
                />
              ),
              line: biome.line,
            })}
          >
            <BiomeArt
              biome={biome}
              state={state}
            />
            <span>{biome.label}</span>
            <kbd className={styles.key}>{i + 1}</kbd>
          </button>
        ))}
      </div>
      <p
        className={styles.status}
        aria-live="polite"
      >
        {ready(state, current)
          ? `${current.line}. Shift clears its plants`
          : `The first stroke adds ${current.label.toLowerCase()}'s texture and models to the scene`}
      </p>
      <BrushSliders
        state={state}
        perform={perform}
      />
    </>
  );
};

/** What each biome paints with, and where to tune it. */
export const BiomeMore: React.FC<Props & { busy: boolean }> = ({ state }) => {
  const biome = biomeById(state.brush.biome);
  const texture = BUILTIN_TEXTURES.find(t => t.id === biome.texture);
  return (
    <div className={styles.biomeMore}>
      <p className={styles.status}>
        {biome.label} paints {texture?.name ?? biome.texture}
        {biome.grass ? ' with grass' : ''}, and scatters:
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
        A heavier model is picked more often. Each model's size, spacing and lean are in Scatter's
        settings; the texture's rules are in Paint's.
      </p>
    </div>
  );
};
