import type { Json } from '../smart-item-updates/merge';
import { entryKey, isEqual } from '../smart-item-updates/merge';

/** Leads to a property of a component: object keys, and for a list what tells its entries apart. */
export type Path = string[];

type JsonObject = Record<string, Json>;

const isObject = (value: Json): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const VECTOR_KEYS = new Set(['x', 'y', 'z', 'w', 'r', 'g', 'b', 'a']);

/** A vector, a rotation or a color: what a creator sees as one value. */
const isVector = (value: JsonObject) => {
  const entries = Object.entries(value);
  return (
    entries.length > 1 &&
    entries.every(([key, item]) => VECTOR_KEYS.has(key) && typeof item === 'number')
  );
};

/** Whether the other properties of a value only make sense together with this kind. */
const isOtherKind = (a: JsonObject, b: JsonObject) =>
  a.$case !== b.$case || ('jsonPayload' in a && 'jsonPayload' in b && a.type !== b.type);

function listKey(item: Json): string | null {
  if (isObject(item) && typeof item.path === 'string' && 'priority' in item) {
    return `script:${item.path}`;
  }
  return entryKey(item);
}

/** The entries by what tells them apart, or null for a list that only makes sense whole. */
function toEntries(list: readonly Json[]): Map<string, Json> | null {
  const entries = new Map<string, Json>();
  for (const item of list) {
    const key = listKey(item);
    if (key === null || entries.has(key)) return null;
    entries.set(key, item);
  }
  return entries;
}

/** The properties in which `mine` differs from `base`, each as small as it makes sense. */
export function findDifferences(base: Json, mine: Json): Path[] {
  const differences: Path[] = [];
  const visit = (a: Json, b: Json, path: Path) => {
    if (isEqual(a, b)) return;
    if (isObject(a) && isObject(b) && !isVector(a) && !isVector(b) && !isOtherKind(a, b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        visit(a[key], b[key], [...path, key]);
      }
      return;
    }
    const [from, to] = [a, b].map(list => (Array.isArray(list) ? toEntries(list) : null));
    if (!from || !to) {
      differences.push(path);
      return;
    }
    for (const key of new Set([...from.keys(), ...to.keys()])) {
      visit(from.get(key), to.get(key), [...path, key]);
    }
  };
  visit(base, mine, []);
  return differences;
}

const child = (value: Json, key: string): Json =>
  Array.isArray(value)
    ? value.find(item => listKey(item) === key)
    : isObject(value) && Object.hasOwn(value, key)
      ? value[key]
      : undefined;

export const getAt = (value: Json, path: Path): Json => path.reduce(child, value);

/**
 * `value` with the property at `path` set, or removed when `next` is undefined. Null when it has
 * no place for that property, such as an entry of a list that isn't there.
 */
export function setAt(value: Json, path: Path, next: Json): { value: Json } | null {
  if (!path.length) return { value: next };
  const [key, ...rest] = path;
  const current = child(value, key);
  if (rest.length && current === undefined) return null;
  const changed = setAt(current, rest, next);
  if (!changed) return null;
  if (Array.isArray(value)) {
    const index = value.findIndex(item => listKey(item) === key);
    const list = [...value];
    if (index === -1) list.push(changed.value);
    else list[index] = changed.value;
    return { value: list.filter(item => item !== undefined) };
  }
  if (!isObject(value)) return null;
  const { [key]: _removed, ...others } = value;
  return {
    value: changed.value === undefined ? others : { ...value, [key]: changed.value },
  };
}

export const isSamePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((key, index) => key === b[index]);
