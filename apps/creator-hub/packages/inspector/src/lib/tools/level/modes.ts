import type { ShapeKind } from './shapes';

/**
 * `push`, `extrude` and `inset` drag a face, `edge` and `corner` those; `cut` slices all round,
 * and `bevel` cuts edges off. `trim` and `railing` add blocks along a line, `repeat` and `mirror`
 * copies.
 * `paint` picks a face to change its look, and `combine` picks whole blocks.
 */
export type LevelMode =
  | ShapeKind
  | 'railing'
  | 'trim'
  | 'push'
  | 'extrude'
  | 'inset'
  | 'edge'
  | 'corner'
  | 'cut'
  | 'bevel'
  | 'paint'
  | 'combine'
  | 'repeat'
  | 'mirror';

export type LevelTask = 'draw' | 'shape' | 'copy' | 'paint' | 'combine';

/** What each task of the tool can do, in the order of its tiles and number keys. */
export const TASKS: Record<LevelTask, LevelMode[]> = {
  draw: ['box', 'ramp', 'stairs', 'cylinder', 'arch', 'railing', 'trim'],
  shape: ['push', 'extrude', 'inset', 'edge', 'corner', 'cut', 'bevel'],
  copy: ['repeat', 'mirror'],
  paint: ['paint'],
  combine: ['combine'],
};

export const taskOf = (mode: LevelMode): LevelTask =>
  (Object.keys(TASKS) as LevelTask[]).find(task => TASKS[task].includes(mode))!;
