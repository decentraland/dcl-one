// A param update is a new value, or a function of the previous one. The functional form lets a nested
// edit compose against the freshest value; a stale snapshot would let the second of two sibling edits revert the first.
export type ParamUpdate<T = unknown> = T | ((prev: T) => T);

export function resolveParamUpdate<T>(update: ParamUpdate<T>, prev: T): T {
  return typeof update === 'function' ? (update as (p: T) => T)(prev) : update;
}
