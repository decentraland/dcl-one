/** Plain JSON, as component values and script layouts are once entities and ids are tokens. */
export type Json = unknown;

const isObject = (value: Json): value is Record<string, Json> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Deep equality that reads a missing key and an undefined one alike. */
export function isEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => isEqual(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key =>
      isEqual(a[key], b[key]),
    );
  }
  return false;
}

/** What tells one entry of a component's list from another, or null for a list merged whole. */
export function entryKey(item: Json): string | null {
  if (!isObject(item)) return null;
  if (typeof item.jsonPayload !== 'undefined') return `action:${item.name}`;
  if (Array.isArray(item.actions)) return `trigger:${item.type}:${item.basicViewId ?? ''}`;
  if (typeof item.clip === 'string') return `clip:${item.clip}`;
  if (typeof item.id !== 'undefined' && typeof item.name === 'string') {
    return `ref:${item.id}:${item.name}`;
  }
  return null;
}

function byKey(list: readonly Json[]): Map<string, Json> | null {
  const entries = new Map<string, Json>();
  for (const item of list) {
    const key = entryKey(item);
    if (key === null || entries.has(key)) return null;
    entries.set(key, item);
  }
  return entries;
}

const hasSameType = (a: Json, b: Json) =>
  (a as { type?: string }).type === (b as { type?: string }).type;

/**
 * Brings `mine` from the defaults it started from (`base`) to the new ones (`theirs`): whatever
 * the creator left at its default takes the new default, whatever they changed stays. Undefined
 * stands for "not there", so it also settles what was added or removed on either side.
 */
export function mergeThreeWay(base: Json, mine: Json, theirs: Json): Json {
  if (isEqual(mine, base)) return theirs;
  if (isEqual(theirs, base) || isEqual(mine, theirs)) return mine;

  // The settings of an action only make sense with its type.
  const isAction = (value: Json) => isObject(value) && 'jsonPayload' in value;
  if (isAction(mine) && isAction(theirs) && !hasSameType(mine, theirs)) return mine;

  if (isObject(mine) && isObject(theirs)) {
    const from = isObject(base) ? base : {};
    const merged: Record<string, Json> = {};
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const value = mergeThreeWay(from[key], mine[key], theirs[key]);
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }

  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const from = byKey(Array.isArray(base) ? base : []);
    const ours = byKey(mine);
    const fresh = byKey(theirs);
    if (!from || !ours || !fresh) return mine;
    return [...new Set([...fresh.keys(), ...ours.keys()])].flatMap(key => {
      const value = mergeThreeWay(from.get(key), ours.get(key), fresh.get(key));
      return value === undefined ? [] : [value];
    });
  }

  return mine;
}
