import React from 'react';
import { TbArrowsVertical, TbBox, TbStackPush, TbX } from 'react-icons/tb';

import { deactivateTool } from '../../../lib/tools/active';
import { PALETTE } from '../../../lib/tools/level/block';
import type { LevelAction, LevelMode, LevelState } from '../../../lib/tools/level/session';
import type { ToolPanelProps } from '../../../lib/tools/types';

import styles from './LevelPanel.module.css';

const MODES: Array<{ mode: LevelMode; label: string; icon: React.ReactNode; help: string }> = [
  {
    mode: 'box',
    label: 'Box',
    icon: <TbBox />,
    help: 'Drag a footprint on the ground, move for the height, then click.',
  },
  {
    mode: 'push',
    label: 'Push / pull',
    icon: <TbArrowsVertical />,
    help: 'Drag a face in or out. Its sides follow.',
  },
  {
    mode: 'extrude',
    label: 'Extrude',
    icon: <TbStackPush />,
    help: 'Drag a face out to add a new section you can shape on its own.',
  },
];

/** Linear to a CSS colour, for a swatch. */
const css = (color: number[]) =>
  `rgb(${color
    .slice(0, 3)
    .map(c => Math.round(255 * c ** (1 / 2.2)))
    .join(' ')})`;

export const LevelPanel: React.FC<ToolPanelProps<LevelState, LevelAction>> = ({
  state,
  perform,
}) => {
  const current = MODES.find(m => m.mode === state.mode)!;
  const help =
    state.drawing === 'height' ? 'Move for the height, then click. Esc cancels.' : current.help;
  return (
    <section
      className={styles.panel}
      aria-label="Level editor"
    >
      <div className={styles.row}>
        {MODES.map(({ mode, label, icon }) => (
          <button
            key={mode}
            type="button"
            className={styles.button}
            aria-pressed={mode === state.mode}
            onClick={() => void perform({ type: 'mode', mode })}
          >
            {icon}
            {label}
          </button>
        ))}
        <button
          type="button"
          className={styles.button}
          aria-label="Close the level editor"
          onClick={deactivateTool}
        >
          <TbX />
        </button>
      </div>
      <p className={styles.help}>
        {state.supported
          ? help
          : 'This viewport can’t draw live shapes, so blocks can’t be edited.'}
      </p>
      {state.selected && (
        <div className={styles.row}>
          {Object.entries(PALETTE).map(([name, { color }]) => (
            <button
              key={name}
              type="button"
              className={styles.swatch}
              style={{ backgroundColor: css(color) }}
              aria-label={`Paint the face ${name}`}
              aria-pressed={state.selected?.material === name}
              onClick={() => void perform({ type: 'material', material: name })}
            />
          ))}
          <button
            type="button"
            className={styles.button}
            aria-pressed={state.outline === 'mesh'}
            onClick={() =>
              void perform({
                type: 'outline',
                outline: state.outline === 'mesh' ? 'lines' : 'mesh',
              })
            }
          >
            Thin outline
          </button>
        </div>
      )}
      <output className={styles.readout}>{state.readout}</output>
      {state.error && (
        <p
          className={styles.error}
          role="alert"
        >
          {state.error}
        </p>
      )}
    </section>
  );
};
