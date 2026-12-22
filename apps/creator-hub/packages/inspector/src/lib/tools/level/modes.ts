import type { ShapeKind } from './shapes';

/**
 * `push`, `extrude` and `inset` drag a face, `edge` and `corner` those; `cut` slices all round.
 * `paint` picks a face to change its look, and `combine` picks whole blocks.
 */
export type LevelMode =
  | ShapeKind
  | 'push'
  | 'extrude'
  | 'inset'
  | 'edge'
  | 'corner'
  | 'cut'
  | 'paint'
  | 'combine';

export type LevelTask = 'draw' | 'shape' | 'paint' | 'combine';

/** What each task of the tool can do, in the order of its tiles and number keys. */
export const TASKS: Record<LevelTask, LevelMode[]> = {
  draw: ['box', 'ramp', 'stairs', 'cylinder', 'arch'],
  shape: ['push', 'extrude', 'inset', 'edge', 'corner', 'cut'],
  paint: ['paint'],
  combine: ['combine'],
};

export const taskOf = (mode: LevelMode): LevelTask =>
  (Object.keys(TASKS) as LevelTask[]).find(task => TASKS[task].includes(mode))!;
