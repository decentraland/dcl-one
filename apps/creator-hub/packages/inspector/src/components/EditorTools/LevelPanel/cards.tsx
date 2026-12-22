import React from 'react';
import {
  TbArrowsVertical,
  TbBox,
  TbBuildingArch,
  TbCopy,
  TbCylinder,
  TbLayersIntersect,
  TbLayersSubtract,
  TbLayersUnion,
  TbLine,
  TbShape,
  TbSlice,
  TbSquareDot,
  TbStack2,
  TbStackPush,
  TbStairs,
  TbTrash,
  TbTriangle,
} from 'react-icons/tb';

import type { CombineKind } from '../../../lib/tools/level/combine';
import type { LevelMode } from '../../../lib/tools/level/modes';
import type { LevelAction, LevelState } from '../../../lib/tools/level/session';
import { GRID_SIZES } from '../../../lib/tools/level/session';
import type { ToolPanelProps } from '../../../lib/tools/types';
import { CheckboxField } from '../../ui';
import { Segmented } from '../TerrainPanel/controls';
import { Hint } from '../shared/Hint';
import { usePreview } from '../shared/preview';

import overlay from '../shared/Overlay.module.css';
import styles from './LevelPanel.module.css';

export type Props = ToolPanelProps<LevelState, LevelAction>;
export type Selected = NonNullable<LevelState['selected']>;

type Tile = { label: string; icon: React.ReactNode; line: string };

const MODE_TILES: Record<Exclude<LevelMode, 'paint' | 'combine'>, Tile> = {
  box: { label: 'Box', icon: <TbBox />, line: 'Walls, floors and steps' },
  ramp: { label: 'Ramp', icon: <TbTriangle />, line: 'A slope to walk up' },
  stairs: { label: 'Stairs', icon: <TbStairs />, line: 'Steps players walk up smoothly' },
  cylinder: { label: 'Cylinder', icon: <TbCylinder />, line: 'Columns and round floors' },
  arch: { label: 'Arch', icon: <TbBuildingArch />, line: 'A round opening to walk through' },
  push: {
    label: 'Push / pull',
    icon: <TbArrowsVertical />,
    line: 'Makes the block longer or shorter on one side',
  },
  extrude: {
    label: 'Extrude',
    icon: <TbStackPush />,
    line: 'Grows a new section out of a face, to shape on its own',
  },
  inset: {
    label: 'Inset',
    icon: <TbSquareDot />,
    line: 'Frames a smaller face inside one, to push or pull next',
  },
  edge: { label: 'Edges', icon: <TbLine />, line: 'Slants a side. Shift+click picks several' },
  corner: {
    label: 'Corners',
    icon: <TbShape />,
    line: 'Moves one point. Shift+click picks several',
  },
  cut: {
    label: 'Loop cut',
    icon: <TbSlice />,
    line: 'Splits the faces all the way round, to shape each part',
  },
};

/** The ways to work in one task, with their number keys. */
export const ModeTiles: React.FC<Props & { label: string; modes: LevelMode[] }> = ({
  state,
  perform,
  label,
  modes,
}) => {
  const hover = usePreview();
  return (
    <div
      className={`${overlay.tiles} ${styles.modes}`}
      role="radiogroup"
      aria-label={label}
    >
      {modes.map((mode, i) => {
        const tile = MODE_TILES[mode as keyof typeof MODE_TILES];
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={mode === state.mode}
            aria-label={tile.label}
            className={overlay.tile}
            {...hover({
              id: `level-${mode}`,
              art: <span className={styles.previewIcon}>{tile.icon}</span>,
              line: tile.line,
            })}
            onClick={() => void perform({ type: 'mode', mode })}
          >
            {tile.icon}
            <span>{tile.label}</span>
            <kbd className={overlay.key}>{i + 1}</kbd>
          </button>
        );
      })}
    </div>
  );
};

const COMBINE_TILES: Array<Tile & { action: LevelAction; id: CombineKind | 'merge' }> = [
  {
    id: 'subtract',
    label: 'Cut out',
    icon: <TbLayersSubtract />,
    line: 'Cuts the blue blocks out of the orange one, for a door or a window',
    action: { type: 'combine', kind: 'subtract' },
  },
  {
    id: 'union',
    label: 'Join',
    icon: <TbLayersUnion />,
    line: 'Makes them one solid shape',
    action: { type: 'combine', kind: 'union' },
  },
  {
    id: 'intersect',
    label: 'Overlap',
    icon: <TbLayersIntersect />,
    line: 'Keeps only the part they share',
    action: { type: 'combine', kind: 'intersect' },
  },
  {
    id: 'merge',
    label: 'Merge',
    icon: <TbStack2 />,
    line: 'Makes them one item, each shape as it is',
    action: { type: 'merge' },
  },
];

export const CombineTiles: React.FC<Props> = ({ state, perform }) => {
  const hover = usePreview();
  return (
    <div
      className={overlay.tiles}
      role="group"
      aria-label="Combine blocks"
    >
      {COMBINE_TILES.map(({ id, label, icon, line, action }) => (
        <button
          key={id}
          type="button"
          className={overlay.tile}
          disabled={!state.selected?.others || state.busy}
          {...hover({
            id: `level-${id}`,
            art: <span className={styles.previewIcon}>{icon}</span>,
            line,
          })}
          onClick={() => void perform(action)}
        >
          {icon}
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
};

export const Snapping: React.FC<Props> = ({ state, perform }) => (
  <div className={styles.snapping}>
    <Hint label="Sizes and positions land on lines this far apart. G over the viewport">
      <span>
        <CheckboxField
          label="Snap to grid (m)"
          checked={state.snapping}
          onChange={e => void perform({ type: 'snapping', on: e.target.checked })}
        />
      </span>
    </Hint>
    <Segmented
      label="Grid size in metres"
      value={String(state.grid)}
      disabled={!state.snapping}
      options={GRID_SIZES.map(size => ({ value: String(size), label: String(size) }))}
      onChange={size => void perform({ type: 'grid', grid: Number(size) })}
    />
  </div>
);

/** What to do with the selected block as a whole. */
export const BlockActions: React.FC<Props & { selected: Selected }> = ({ perform, selected }) => (
  <div className={overlay.actions}>
    <button
      type="button"
      className={overlay.action}
      onClick={() => void perform({ type: 'duplicate' })}
    >
      <TbCopy aria-hidden="true" /> Duplicate
    </button>
    <Hint label="Delete over the viewport">
      <button
        type="button"
        className={overlay.action}
        onClick={() => void perform({ type: 'delete' })}
      >
        <TbTrash aria-hidden="true" />{' '}
        {selected.others > 0 ? `Delete ${selected.others + 1} blocks` : 'Delete'}
      </button>
    </Hint>
  </div>
);
