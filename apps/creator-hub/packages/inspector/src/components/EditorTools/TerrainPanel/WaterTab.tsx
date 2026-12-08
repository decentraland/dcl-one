import React from 'react';
import { TbTrash } from 'react-icons/tb';

import { WATER_STYLES } from '../../../lib/tools/terrain/codec';
import type { WaterStyle } from '../../../lib/tools/terrain/codec';
import { CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

const STYLE_LABELS: Record<WaterStyle, string> = {
  lake: 'Lake',
  tropical: 'Tropical',
  swamp: 'Swamp',
};

export const WaterTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={styles.section}>
    <p className={styles.text}>
      Click inside a hollow to fill it up to where it would spill. Water has no collider, so avatars
      wade through it.
    </p>
    <p className={styles.hint}>
      The ground can't go below 0 m, so raise the base level first (Generate tab) to dig deep ponds.
    </p>
    <p
      className={styles.text}
      aria-live="polite"
    >
      {state.waterHover === null
        ? 'Point at the ground to see where water would fill.'
        : state.waterHover === 'runs-off'
          ? 'Water would run off the scene from here.'
          : `Fills to ${state.waterHover.toFixed(2)} m here (outlined in the viewport).`}
    </p>
    {state.water.length === 0 && <p className={styles.hint}>No water yet.</p>}
    {state.water.map(body => (
      <div
        key={body.id}
        className={styles.layerEditor}
      >
        <div className={styles.rowBetween}>
          <span className={styles.itemTitle}>{body.id}</span>
          <button
            type="button"
            className={styles.iconButton}
            disabled={busy}
            aria-label={`Remove ${body.id}`}
            title="Remove this water"
            onClick={() => void perform({ type: 'removeWater', id: body.id })}
          >
            <TbTrash />
          </button>
        </div>
        <CommitRange
          label="Level (m)"
          min={0}
          max={Math.max(1, Math.floor(state.maxHeight))}
          step={0.05}
          value={body.level}
          disabled={busy}
          onCommit={level => void perform({ type: 'setWater', id: body.id, level })}
        />
        <Segmented
          label="Water style"
          value={body.style}
          disabled={busy}
          options={WATER_STYLES.map(style => ({ value: style, label: STYLE_LABELS[style] }))}
          onChange={style => void perform({ type: 'setWater', id: body.id, style })}
        />
        {body.empty && (
          <p className={styles.hint}>
            Below the ground where it was placed: raise the level to see it.
          </p>
        )}
      </div>
    ))}
  </section>
);
