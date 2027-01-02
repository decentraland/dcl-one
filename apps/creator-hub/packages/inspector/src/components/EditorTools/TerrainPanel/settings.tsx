import React from 'react';

import { t } from '../../../lib/i18n';
import { Button } from '../../Button';
import { CheckboxField } from '../../ui';
import type { MeshDetail } from '../../../lib/tools/terrain/codec';
import { CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

const DETAILS: { value: MeshDetail; label: string; hint: string }[] = [
  { value: 'exact', label: t('Exact'), hint: t('Every grid point: most triangles') },
  {
    value: 'balanced',
    label: t('Balanced'),
    hint: t('Within 2 cm of the heights; soft paint borders in 0.5 m steps'),
  },
  {
    value: 'light',
    label: t('Light'),
    hint: t('Within 6 cm; soft paint borders in 1 m steps: fewest triangles'),
  },
];

/** Edge lock, mesh detail, grid size and removal: what a creator sets once. */
export const Settings: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={`${styles.section} ${styles.settings}`}>
    <CheckboxField
      label={t("Keep the scene's outer edge at ground level")}
      checked={state.edges.lock}
      disabled={busy}
      onChange={e =>
        void perform({ type: 'setEdges', edges: { ...state.edges, lock: e.target.checked } })
      }
    />
    {state.edges.lock && (
      <CommitRange
        label={t('Edge slope width (m)')}
        min={0}
        max={8}
        step={0.5}
        value={state.edges.falloff}
        disabled={busy}
        onCommit={falloff => void perform({ type: 'setEdges', edges: { ...state.edges, falloff } })}
      />
    )}
    <span className={styles.label}>{t('Mesh detail')}</span>
    <Segmented
      label={t('Mesh detail')}
      value={state.meshDetail}
      options={DETAILS}
      disabled={busy}
      onChange={detail => void perform({ type: 'setMeshDetail', detail })}
    />
    <span className={styles.label}>{t('Grid')}</span>
    <Segmented
      label={t('Grid size')}
      value={String(state.cellSize) as '0.5' | '0.25'}
      options={[
        { value: '0.5', label: '0.5 m', hint: t('Coarser: smaller files') },
        { value: '0.25', label: '0.25 m', hint: t('Finer detail for sculpting and paint') },
      ]}
      disabled={busy}
      onChange={size => void perform({ type: 'setCellSize', cellSize: Number(size) as 0.5 | 0.25 })}
    />
    <CheckboxField
      label={t('Texture cliffs from the side')}
      checked={state.cliffProjection}
      disabled={busy}
      onChange={e =>
        void perform({ type: 'setLook', patch: { cliffProjection: e.target.checked } })
      }
    />
    <p className={styles.hint}>
      {t('Steep faces take their texture from the side instead of stretching it from above.')}
    </p>
    <CheckboxField
      label={t('Break up texture repeats')}
      checked={state.breakUpRepeats}
      disabled={busy}
      onChange={e => void perform({ type: 'setLook', patch: { breakUpRepeats: e.target.checked } })}
    />
    <p className={styles.hint}>
      {t(
        "Turns and shifts the texture in large patches so the same tile doesn't line up across a slope.",
      )}
    </p>
    <p className={styles.hint}>
      {t(
        'Highest point allowed: {maxHeight} m. Changing the grid resamples the ground (one undo step).',
        { maxHeight: state.maxHeight.toFixed(1) },
      )}
    </p>
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => void perform({ type: 'remove' })}
    >
      {t('Remove terrain')}
    </Button>
  </section>
);
