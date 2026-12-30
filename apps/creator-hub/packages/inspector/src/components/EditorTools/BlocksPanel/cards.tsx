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
import { t } from '../../../lib/i18n';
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
  box: { label: t('Box'), icon: <TbBox />, line: t('Walls, floors and steps') },
  ramp: { label: t('Ramp'), icon: <TbTriangle />, line: t('A slope to walk up') },
  stairs: { label: t('Stairs'), icon: <TbStairs />, line: t('Steps players walk up smoothly') },
  cylinder: { label: t('Cylinder'), icon: <TbCylinder />, line: t('Columns and round floors') },
  arch: { label: t('Arch'), icon: <TbBuildingArch />, line: t('A round opening to walk through') },
  railing: { label: t('Railing'), icon: <TbFence />, line: t('Posts and rails, on stairs too') },
  trim: {
    label: t('Trim'),
    icon: <TbBorderOuter />,
    line: t('Skirtings, cornices, door and window frames'),
  },
  push: {
    label: t('Push / pull'),
    icon: <TbArrowsVertical />,
    line: t('Makes the block longer or shorter on one side'),
  },
  extrude: {
    label: t('Extrude'),
    icon: <TbStackPush />,
    line: t('Grows a new section out of a face, to shape on its own'),
  },
  inset: {
    label: t('Inset'),
    icon: <TbSquareDot />,
    line: t('Frames a smaller face inside one, to push or pull next'),
  },
  edge: {
    label: t('Edges'),
    icon: <TbLine />,
    line: t('Slants a side. Shift+click picks several'),
  },
  corner: {
    label: t('Corners'),
    icon: <TbShape />,
    line: t('Moves one point. Shift+click picks several'),
  },
  cut: {
    label: t('Loop cut'),
    icon: <TbSlice />,
    line: t('Splits the faces all the way round, to shape each part'),
  },
  bevel: {
    label: t('Bevel'),
    icon: <TbRadiusTopRight />,
    line: t('Cuts an edge off, flat or round. A face takes all its edges'),
  },
  repeat: {
    label: t('Repeat'),
    icon: <TbBoxMultiple />,
    line: t('A row of copies, for columns and fences'),
  },
  mirror: {
    label: t('Mirror'),
    icon: <TbFlipVertical />,
    line: t('A mirrored copy against one side'),
  },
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
    label: t('Cut out'),
    icon: <TbLayersSubtract />,
    line: t('Cuts the blue blocks out of the orange one, which stays'),
    action: { type: 'combine', kind: 'subtract' },
  },
  {
    id: 'union',
    label: t('Join'),
    icon: <TbLayersUnion />,
    line: t('Makes them one solid shape'),
    action: { type: 'combine', kind: 'union' },
  },
  {
    id: 'intersect',
    label: t('Overlap'),
    icon: <TbLayersIntersect />,
    line: t('Keeps only the part they share'),
    action: { type: 'combine', kind: 'intersect' },
  },
  {
    id: 'merge',
    label: t('Merge'),
    icon: <TbStack2 />,
    line: t('Makes them one item, each shape as it is'),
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
      aria-label={t('Combine blocks')}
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
    <dl aria-label={t('What Cut out does with each block')}>
      <div data-role="stays">
        <dt>{t('Orange block')}</dt>
        <dd>{t('Stays')}</dd>
      </div>
      {others > 0 && (
        <div data-role="cuts">
          <dt>{others === 1 ? t('Blue block') : t('{others} blue blocks', { others })}</dt>
          <dd>{t('Cut out of it, then gone')}</dd>
        </div>
      )}
    </dl>
    {others === 1 && (
      <Hint label={t('Keep the other block instead')}>
        <button
          type="button"
          className={overlay.action}
          disabled={state.busy}
          onClick={() => void perform({ type: 'swap' })}
        >
          <TbArrowsExchange aria-hidden="true" /> {t('Swap')}
        </button>
      </Hint>
    )}
  </div>
);

/** While the editor's own selection has the viewport: what to do there, and the way back. */
export const AsideCard: React.FC<Props> = ({ state, perform }) => {
  const title = state.aside === 'item' ? t('Pick an item') : t('Move blocks');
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
            {t('Cancel')}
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
    <Hint label={t('Sizes and positions land on lines this far apart. G over the viewport')}>
      <span>
        <CheckboxField
          label={t('Snap to grid (m)')}
          checked={state.snapping}
          onChange={e => void perform({ type: 'snapping', on: e.target.checked })}
        />
      </span>
    </Hint>
    <Segmented
      label={t('Grid size in metres')}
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
          label={t('Bevel')}
          value={options.round ? 'round' : 'flat'}
          options={[
            { value: 'flat', label: t('Flat') },
            { value: 'round', label: t('Round') },
          ]}
          onChange={value => set({ round: value === 'round' })}
        />
      );
    case 'trim':
      return (
        <>
          <Segmented
            label={t('Trim')}
            value={options.trimAround ? 'around' : 'edge'}
            options={[
              { value: 'around', label: t('All round') },
              { value: 'edge', label: t('One edge') },
            ]}
            onChange={value => set({ trimAround: value === 'around' })}
          />
          {size('trimDepth', t('Stands out'))}
        </>
      );
    case 'railing':
      return (
        <>
          <Segmented
            label={t('Railing')}
            value={options.railingOf}
            options={[
              { value: 'posts', label: t('Posts and rails') },
              { value: 'item', label: t('An item'), hint: t('Copies of an item of your scene') },
            ]}
            onChange={railingOf => {
              set({ railingOf });
              if (railingOf === 'item' && !item) void perform({ type: 'pickItem', on: true });
            }}
          />
          {options.railingOf === 'posts' ? (
            <>
              {size('railingHeight', t('Height'))}
              {size('railingSpacing', t('Between posts'))}
            </>
          ) : (
            <>
              <div className={overlay.actions}>
                <button
                  type="button"
                  className={`${overlay.action} ${styles.item}`}
                  aria-label={
                    item ? t('Repeats {item}. Pick another item', { item }) : t('Pick an item')
                  }
                  onClick={() => void perform({ type: 'pickItem', on: true })}
                >
                  <TbPointer aria-hidden="true" />
                  <span>{item ?? t('Pick an item')}</span>
                </button>
              </div>
              {item && (
                <>
                  {size('itemEvery', t('One every'))}
                  <div className={styles.snapping}>
                    <Hint label={t('From the way that lays its long side along the railing')}>
                      <span>{t('Turn each one (°)')}</span>
                    </Hint>
                    <Segmented
                      label={t('Turn each one')}
                      value={String(options.itemTurn)}
                      options={[0, 90, 180, 270].map(turn => ({
                        value: String(turn),
                        label: String(turn),
                      }))}
                      onChange={turn => set({ itemTurn: Number(turn) })}
                    />
                  </div>
                  <p className={overlay.status}>
                    {t('Copies its model, not its scripts or actions.')}
                  </p>
                </>
              )}
            </>
          )}
        </>
      );
    case 'repeat':
      return size('gap', t('Gap'));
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
      <TbCopy aria-hidden="true" /> {t('Duplicate')}
    </button>
    <Hint label={t('Delete over the viewport')}>
      <button
        type="button"
        className={overlay.action}
        onClick={() => void perform({ type: 'delete' })}
      >
        <TbTrash aria-hidden="true" />{' '}
        {selected.others > 0
          ? t('Delete {count, plural, one {# block} other {# blocks}}', {
              count: selected.others + 1,
            })
          : t('Delete')}
      </button>
    </Hint>
  </div>
);
