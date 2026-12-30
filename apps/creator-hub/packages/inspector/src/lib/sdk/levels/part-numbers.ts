import { hash } from './format';

/** Above the numbers that a level gets when it is made. */
const FIRST = 2 ** 16;
/**
 * The SDK has no name between players for a part from this number on (`toPartName` in its
 * `level-parts.ts`): who joins later would have such a part twice.
 */
const LIMIT = 511 * 2 ** 15;
const COUNT = LIMIT - FIRST;

/**
 * A number for a part that is added to a level. Two scenes can each add one to the same level, and
 * the copies would take the one for the other if both got the next number.
 */
export function createPartNumber(isTaken: (part: number) => boolean): number {
  for (;;) {
    const part = FIRST + Math.floor(Math.random() * COUNT);
    if (!isTaken(part)) return part;
  }
}

/**
 * A number for a part that a level gets because one inside it did. It is the same in every scene,
 * so that the level is as well.
 */
export function getInnerPartNumber(
  top: number,
  part: number,
  isTaken: (part: number) => boolean,
): number {
  for (let count = 0; ; count++) {
    const number = FIRST + (parseInt(hash(`${top}:${part}:${count}`), 16) % COUNT);
    if (!isTaken(number)) return number;
  }
}
