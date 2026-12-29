import type { Budget } from '../../../lib/tools/blocks/limits';
import type { BlocksMode } from '../../../lib/tools/blocks/modes';
import { taskOf } from '../../../lib/tools/blocks/modes';
import type { BlocksState } from '../../../lib/tools/blocks/session';

const DRAW = 'Drag on the ground or on a block';
const START: Record<BlocksMode, string> = {
  box: `${DRAW} to draw a box.`,
  ramp: `${DRAW}. It rises the way you drag.`,
  stairs: `${DRAW}. They rise the way you drag.`,
  cylinder: `${DRAW} to draw a cylinder.`,
  arch: `${DRAW}. It spans the longer side.`,
  railing: 'Drag from one end of the railing to the other, up stairs too.',
  trim: 'Point near an edge, then drag away from it.',
  push: 'Drag a face in or out. Its sides follow.',
  extrude: 'Drag a face out to add a new section to the block.',
  inset: 'Drag on a face to frame a smaller one inside it.',
  edge: 'Drag an edge up, down or sideways.',
  corner: 'Click a block to see its corners, then drag one.',
  cut: 'Point near an edge, then click to cut all the way round.',
  bevel: 'Drag an edge, or a face to take all its edges.',
  repeat: 'Drag a block the way its copies go.',
  mirror: 'Click the side to mirror the block against.',
  paint: 'Click a face to paint it.',
  combine: 'Click the block to keep.',
};

/** What to do next, in one line. */
export const nextStep = (state: BlocksState): string => {
  const { mode, drawing, selected, blocks, aside } = state;
  if (aside === 'item') return 'Click the item to repeat, here or in the entity list.';
  if (aside === 'arrange') {
    return 'Click a block and drag its handles. Pick a Blocks tool, or press Esc, to go on building.';
  }
  if (drawing === 'footprint') return 'Drag to size it, then let go.';
  if (drawing === 'height') return 'Move up for the height, then click. Esc cancels.';
  if (blocks === 0 && (mode === 'trim' || taskOf(mode) !== 'draw')) {
    return 'There are no blocks yet. Draw one first.';
  }
  if (selected && mode === 'paint') return 'Pick a colour or a texture, or click another face.';
  if (selected && mode === 'combine') {
    return selected.others === 0
      ? 'This one stays. Now click the blocks to combine with it.'
      : 'Point at a choice to see what it makes, then click it.';
  }
  if (selected && (mode === 'corner' || mode === 'edge')) {
    return `Drag ${mode === 'corner' ? 'a corner' : 'an edge'}. Shift+click picks several.`;
  }
  if (mode === 'railing' && state.options.railingOf === 'item') {
    return state.item
      ? 'Drag from one end to the other. Copies stand on stairs and slopes too.'
      : 'Pick an item of your scene to repeat, such as a fence.';
  }
  return START[mode];
};

/** The one thing worth saying at the pointer right now, if anything. */
export const cursorText = ({ mode, drawing, readout }: BlocksState): string | null => {
  if (!readout) return null;
  if (drawing === 'height') return `${readout} · click`;
  return mode === 'cut' ? `${readout} · click to cut` : readout;
};

const COUNTS: Array<{ key: keyof Budget; label: string; what: string }> = [
  { key: 'triangles', label: 'Triangles', what: 'The flat pieces your blocks are made of' },
  { key: 'materials', label: 'Materials', what: 'Different colours and textures on your blocks' },
  { key: 'textures', label: 'Textures', what: 'Different images on your blocks' },
  { key: 'bodies', label: 'Bodies', what: 'Drawn and solid parts of your blocks' },
  { key: 'entities', label: 'Entities', what: 'Every item of the scene' },
  { key: 'files', label: 'Files', what: 'Old ones go when you reopen the scene' },
];

const levelOf = (share: number) => (share > 1 ? 'over' : share >= 0.8 ? 'near' : 'ok');

/** Each count of the scene budget, and the one nearest its limit. */
export const budgetOf = ({ usage, budget }: Pick<BlocksState, 'usage' | 'budget'>) => {
  const counts = COUNTS.map(count => {
    const [used, limit] = [usage[count.key], budget[count.key]];
    const share = used / Math.max(1, limit);
    return { ...count, used, limit, share, level: levelOf(share) as 'ok' | 'near' | 'over' };
  });
  return { counts, worst: counts.reduce((a, b) => (b.share > a.share ? b : a)) };
};
