import type { Budget } from '../../../lib/tools/blocks/limits';
import type { BlocksMode } from '../../../lib/tools/blocks/modes';
import { t } from '../../../lib/i18n';
import { taskOf } from '../../../lib/tools/blocks/modes';
import type { BlocksState } from '../../../lib/tools/blocks/session';

const START: Record<BlocksMode, string> = {
  box: t('Drag on the ground or on a block to draw a box.'),
  ramp: t('Drag on the ground or on a block. It rises the way you drag.'),
  stairs: t('Drag on the ground or on a block. They rise the way you drag.'),
  cylinder: t('Drag on the ground or on a block to draw a cylinder.'),
  arch: t('Drag on the ground or on a block. It spans the longer side.'),
  railing: t('Drag from one end of the railing to the other, up stairs too.'),
  trim: t('Point near an edge, then drag away from it.'),
  push: t('Drag a face in or out. Its sides follow.'),
  extrude: t('Drag a face out to add a new section to the block.'),
  inset: t('Drag on a face to frame a smaller one inside it.'),
  edge: t('Drag an edge up, down or sideways.'),
  corner: t('Click a block to see its corners, then drag one.'),
  cut: t('Point near an edge, then click to cut all the way round.'),
  bevel: t('Drag an edge, or a face to take all its edges.'),
  repeat: t('Drag a block the way its copies go.'),
  mirror: t('Click the side to mirror the block against.'),
  paint: t('Click a face to paint it.'),
  combine: t('Click the block to keep.'),
};

/** What to do next, in one line. */
export const nextStep = (state: BlocksState): string => {
  const { mode, drawing, selected, blocks, aside } = state;
  if (aside === 'item') return t('Click the item to repeat, here or in the entity list.');
  if (aside === 'arrange') {
    return t(
      'Click a block and drag its handles. Pick a Blocks tool, or press Esc, to go on building.',
    );
  }
  if (drawing === 'footprint') return t('Drag to size it, then let go.');
  if (drawing === 'height') return t('Move up for the height, then click. Esc cancels.');
  if (blocks === 0 && (mode === 'trim' || taskOf(mode) !== 'draw')) {
    return t('There are no blocks yet. Draw one first.');
  }
  if (selected && mode === 'paint') return t('Pick a colour or a texture, or click another face.');
  if (selected && mode === 'combine') {
    return selected.others === 0
      ? t('This one stays. Now click the blocks to combine with it.')
      : t('Point at a choice to see what it makes, then click it.');
  }
  if (selected && (mode === 'corner' || mode === 'edge')) {
    return mode === 'corner'
      ? t('Drag a corner. Shift+click picks several.')
      : t('Drag an edge. Shift+click picks several.');
  }
  if (mode === 'railing' && state.options.railingOf === 'item') {
    return state.item
      ? t('Drag from one end to the other. Copies stand on stairs and slopes too.')
      : t('Pick an item of your scene to repeat, such as a fence.');
  }
  return START[mode];
};

/** The one thing worth saying at the pointer right now, if anything. */
export const cursorText = ({ mode, drawing, readout }: BlocksState): string | null => {
  if (!readout) return null;
  if (drawing === 'height') return t('{readout} · click', { readout });
  return mode === 'cut' ? t('{readout} · click to cut', { readout }) : readout;
};

const COUNTS: Array<{ key: keyof Budget; label: string; what: string }> = [
  { key: 'triangles', label: t('Triangles'), what: t('The flat pieces your blocks are made of') },
  {
    key: 'materials',
    label: t('Materials'),
    what: t('Different colours and textures on your blocks'),
  },
  { key: 'textures', label: t('Textures'), what: t('Different images on your blocks') },
  { key: 'bodies', label: t('Bodies'), what: t('Drawn and solid parts of your blocks') },
  { key: 'entities', label: t('Entities'), what: t('Every item of the scene') },
  { key: 'files', label: t('Files'), what: t('Old ones go when you reopen the scene') },
];

const levelOf = (share: number) => (share > 1 ? 'over' : share >= 0.8 ? 'near' : 'ok');

/** Each count of the scene budget, and the one nearest its limit. */
export const budgetOf = (usage: Budget, budget: Budget) => {
  const counts = COUNTS.map(count => {
    const [used, limit] = [usage[count.key], budget[count.key]];
    const share = used / Math.max(1, limit);
    return { ...count, used, limit, share, level: levelOf(share) as 'ok' | 'near' | 'over' };
  });
  return { counts, worst: counts.reduce((a, b) => (b.share > a.share ? b : a)) };
};
