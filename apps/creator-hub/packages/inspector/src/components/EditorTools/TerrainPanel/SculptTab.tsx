import React, { useState } from 'react';

import { Button } from '../../Button';
import { RangeField } from '../../ui';
import type { SculptKind } from '../../../lib/tools/terrain/session';
import { BrushBlock, Segmented, numberOf } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

const SCULPT: { value: SculptKind; label: string; hint: string }[] = [
  { value: 'raise', label: 'Raise', hint: 'Lift the ground (1). Shift lowers.' },
  { value: 'lower', label: 'Lower', hint: 'Dig the ground (2). Shift raises.' },
  { value: 'smooth', label: 'Smooth', hint: 'Even out bumps (3). Hold Ctrl with any brush.' },
  { value: 'flatten', label: 'Flatten', hint: 'Level to one height (4). Alt+click picks it.' },
  { value: 'ramp', label: 'Ramp', hint: 'Click a start, then an end (5). Esc cancels.' },
];

export const SculptTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [fill, setFill] = useState(0);
  const kind = state.brush.kind;
  return (
    <>
      <section className={styles.section}>
        <Segmented
          label="Sculpt brush"
          value={kind}
          options={SCULPT}
          onChange={value => void perform({ type: 'setBrush', brush: { kind: value } })}
        />
        <BrushBlock
          state={state}
          perform={perform}
          strength={kind !== 'ramp'}
          falloff={kind !== 'ramp'}
          sizeLabel={kind === 'ramp' ? 'Half width (m)' : 'Size (m)'}
        />
        {kind === 'flatten' && (
          <p className={styles.hint}>
            {state.flattenHeight === null ? (
              'Levels to the height where each stroke starts. Alt+click to pick one.'
            ) : (
              <>
                Levels to {state.flattenHeight.toFixed(2)} m.{' '}
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => void perform({ type: 'setFlattenHeight', height: null })}
                >
                  Use each stroke's start
                </button>
              </>
            )}
          </p>
        )}
        {kind === 'ramp' && (
          <p className={styles.hint}>
            {state.rampStart
              ? `Starts at ${state.rampStart.y.toFixed(2)} m. Click where it should end; Esc cancels.`
              : 'Click where the ramp starts.'}
          </p>
        )}
      </section>
      <section className={styles.section}>
        <span className={styles.label}>Fill</span>
        <div className={styles.row}>
          <RangeField
            label="Height (m)"
            min={0}
            max={Math.max(1, Math.floor(state.maxHeight))}
            step={0.5}
            value={fill}
            onChange={e => setFill(numberOf(e))}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'fill', height: fill })}
          >
            Fill
          </Button>
        </div>
        <p className={styles.hint}>Sets all the ground to one height (scene edges still meet 0).</p>
      </section>
    </>
  );
};
