import React from 'react';
import {
  TbArrowsExchange,
  TbArrowsVertical,
  TbBorderOuter,
  TbBox,
  TbBoxMultiple,
  TbBuildingArch,
  TbCopy,
  TbCylinder,
  TbFence,
  TbFlipVertical,
  TbLayersIntersect,
  TbLayersSubtract,
  TbLayersUnion,
  TbLine,
  TbPointer,
  TbRadiusTopRight,
  TbShape,
  TbSlice,
  TbSquareDot,
  TbStack2,
  TbStackPush,
  TbStairs,
  TbTrash,
  TbTriangle,
} from 'react-icons/tb';

import type { CombineKind } from '../../../lib/tools/blocks/combine';
import type { BlocksMode } from '../../../lib/tools/blocks/modes';
import type { BlocksAction, BlocksOptions, BlocksState } from '../../../lib/tools/blocks/session';
import { GRID_SIZES } from '../../../lib/tools/blocks/session';
import type { ToolPanelProps } from '../../../lib/tools/types';
import { CheckboxField } from '../../ui';
import { CommitRange, Segmented } from '../TerrainPanel/controls';
import { Hint } from '../shared/Hint';
import type { Preview } from '../shared/preview';
import { usePreview } from '../shared/preview';
import { nextStep } from './labels';

import overlay from '../shared/Overlay.module.css';
import styles from './BlocksPanel.module.css';

export type Props = ToolPanelProps<BlocksState, BlocksAction>;
export type Selected = NonNullable<BlocksState['selected']>;

type Tile = { label: string; icon: React.ReactNode; line: string };

const MODE_TILES: Record<Exclude<BlocksMode, 'paint' | 'combine'>, Tile> = {
  box: { label: 'Box', icon: <TbBox />, line: 'Walls, floors and steps' },
  ramp: { label: 'Ramp', icon: <TbTriangle />, line: 'A slope to walk up' },
  stairs: { label: 'Stairs', icon: <TbStairs />, line: 'Steps players walk up smoothly' },
  cylinder: { label: 'Cylinder', icon: <TbCylinder />, line: 'Columns and round floors' },
  arch: { label: 'Arch', icon: <TbBuildingArch />, line: 'A round opening to walk through' },
  railing: { label: 'Railing', icon: <TbFence />, line: 'Posts and rails, on stairs too' },
  trim: {
    label: 'Trim',
    icon: <TbBorderOuter />,
    line: 'Skirtings, cornices, door and window frames',
  },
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
  bevel: {
    label: 'Bevel',
    icon: <TbRadiusTopRight />,
    line: 'Cuts an edge off, flat or round. A face takes all its edges',
  },
  repeat: {
    label: 'Repeat',
    icon: <TbBoxMultiple />,
    line: 'A row of copies, for columns and fences',
  },
  mirror: { label: 'Mirror', icon: <TbFlipVertical />, line: 'A mirrored copy against one side' },
};

/** The ways to work in one task, with their number keys. */
export const ModeTiles: React.FC<Props & { label: string; modes: BlocksMode[] }> = ({
  state,
  perform,
  label,
  modes,
}) => {
  const hover = usePreview();
  return (
    <div
      className={overlay.tiles}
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
            className={`${overlay.tile} ${styles.tile}`}
            {...hover({
              id: `blocks-${mode}`,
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

const COMBINE_TILES: Array<Tile & { action: BlocksAction; id: CombineKind | 'merge' }> = [
  {
    id: 'subtract',
    label: 'Cut out',
    icon: <TbLayersSubtract />,
    line: 'Cuts the blue blocks out of the orange one, which stays',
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
  /** Pointing at a choice shows what it makes in the viewport too. */
  const shown = (id: CombineKind | 'merge', preview: Preview) => {
    const { onMouseEnter, onMouseLeave, onFocus, onBlur } = hover(preview);
    // Merged shapes look as they do now.
    const kind = id === 'merge' ? null : id;
    const show = (first: () => void, what: CombineKind | null) => () => {
      first();
      void perform({ type: 'try', kind: what });
    };
    return {
      onMouseEnter: show(onMouseEnter, kind),
      onMouseLeave: show(onMouseLeave, null),
      onFocus: show(onFocus, kind),
      onBlur: show(onBlur, null),
    };
  };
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
          className={`${overlay.tile} ${styles.tile}`}
          disabled={!state.selected?.others || state.busy}
          {...shown(id, {
            id: `blocks-${id}`,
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

/** Which picked block stays and which ones only take space out of it, by their outlines. */
export const CombineRoles: React.FC<Props & { selected: Selected }> = ({
  state,
  perform,
  selected: { others },
}) => (
  <div className={styles.roles}>
    <dl aria-label="What Cut out does with each block">
      <div data-role="stays">
        <dt>Orange block</dt>
        <dd>Stays</dd>
      </div>
      {others > 0 && (
        <div data-role="cuts">
          <dt>{others === 1 ? 'Blue block' : `${others} blue blocks`}</dt>
          <dd>Cut out of it, then gone</dd>
        </div>
      )}
    </dl>
    {others === 1 && (
      <Hint label="Keep the other block instead">
        <button
          type="button"
          className={overlay.action}
          disabled={state.busy}
          onClick={() => void perform({ type: 'swap' })}
        >
          <TbArrowsExchange aria-hidden="true" /> Swap
        </button>
      </Hint>
    )}
  </div>
);

/** While the editor's own selection has the viewport: what to do there, and the way back. */
export const AsideCard: React.FC<Props> = ({ state, perform }) => {
  const title = state.aside === 'item' ? 'Pick an item' : 'Move blocks';
  return (
    <div
      className={overlay.card}
      role="group"
      aria-label={title}
    >
      <header className={overlay.cardHeader}>
        <h2 className={overlay.cardTitle}>{title}</h2>
      </header>
      <p
        className={overlay.status}
        aria-live="polite"
      >
        {nextStep(state)}
      </p>
      {state.aside === 'item' && (
        <div className={overlay.actions}>
          <button
            type="button"
            className={overlay.action}
            onClick={() => void perform({ type: 'pickItem', on: false })}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
};

/** The least, the most and the steps of each size, in metres. */
const SIZES: Record<
  'trimDepth' | 'railingHeight' | 'railingSpacing' | 'itemEvery' | 'gap',
  [number, number, number]
> = {
  trimDepth: [0.05, 0.5, 0.05],
  railingHeight: [0.5, 2, 0.1],
  railingSpacing: [0.5, 4, 0.25],
  itemEvery: [0.1, 16, 0.01],
  gap: [0, 8, 0.25],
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

/** The sizes and choices of what the mode makes next. */
export const ModeOptions: React.FC<Props> = ({ state: { mode, options, item }, perform }) => {
  const set = (patch: Partial<BlocksOptions>) => void perform({ type: 'options', options: patch });
  const size = (key: keyof typeof SIZES, label: string) => {
    const [min, max, step] = SIZES[key];
    return (
      <CommitRange
        label={`${label} (m)`}
        min={min}
        max={max}
        step={step}
        value={options[key]}
        onCommit={value => set({ [key]: value })}
      />
    );
  };
  switch (mode) {
    case 'bevel':
      return (
        <Segmented
          label="Bevel"
          value={options.round ? 'round' : 'flat'}
          options={[
            { value: 'flat', label: 'Flat' },
            { value: 'round', label: 'Round' },
          ]}
          onChange={value => set({ round: value === 'round' })}
        />
      );
    case 'trim':
      return (
        <>
          <Segmented
            label="Trim"
            value={options.trimAround ? 'around' : 'edge'}
            options={[
              { value: 'around', label: 'All round' },
              { value: 'edge', label: 'One edge' },
            ]}
            onChange={value => set({ trimAround: value === 'around' })}
          />
          {size('trimDepth', 'Stands out')}
        </>
      );
    case 'railing':
      return (
        <>
          <Segmented
            label="Railing"
            value={options.railingOf}
            options={[
              { value: 'posts', label: 'Posts and rails' },
              { value: 'item', label: 'An item', hint: 'Copies of an item of your scene' },
            ]}
            onChange={railingOf => {
              set({ railingOf });
              if (railingOf === 'item' && !item) void perform({ type: 'pickItem', on: true });
            }}
          />
          {options.railingOf === 'posts' ? (
            <>
              {size('railingHeight', 'Height')}
              {size('railingSpacing', 'Between posts')}
            </>
          ) : (
            <>
              <div className={overlay.actions}>
                <button
                  type="button"
                  className={`${overlay.action} ${styles.item}`}
                  aria-label={item ? `Repeats ${item}. Pick another item` : 'Pick an item'}
                  onClick={() => void perform({ type: 'pickItem', on: true })}
                >
                  <TbPointer aria-hidden="true" />
                  <span>{item ?? 'Pick an item'}</span>
                </button>
              </div>
              {item && (
                <>
                  {size('itemEvery', 'One every')}
                  <div className={styles.snapping}>
                    <Hint label="From the way that lays its long side along the railing">
                      <span>Turn each one (°)</span>
                    </Hint>
                    <Segmented
                      label="Turn each one"
                      value={String(options.itemTurn)}
                      options={[0, 90, 180, 270].map(turn => ({
                        value: String(turn),
                        label: String(turn),
                      }))}
                      onChange={turn => set({ itemTurn: Number(turn) })}
                    />
                  </div>
                  <p className={overlay.status}>Copies its model, not its scripts or actions.</p>
                </>
              )}
            </>
          )}
        </>
      );
    case 'repeat':
      return size('gap', 'Gap');
    default:
      return null;
  }
};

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
