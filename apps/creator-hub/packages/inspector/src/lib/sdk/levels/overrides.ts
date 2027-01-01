import type { Entity, IEngine } from '@dcl/ecs';

import type { LevelOverride } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { getPlatformConfig, movePlatformTween } from '../operations/platform-tween';
import { createTokens } from '../smart-item-updates/composite';
import type { Json } from '../smart-item-updates/merge';
import { isEqual } from '../smart-item-updates/merge';
import type { Copy } from './copies';
import { findCopy, getPart } from './copies';
import type { Level } from './level';
import type { Link } from './links';
import { getLinks, getTransforms, toEntityMap } from './links';
import {
  findOverrides,
  getNames,
  hasOtherInputs,
  isSameName,
  isValue,
  NAME,
  readPart,
  TOP_PART,
} from './parts';
import { getAt, isSamePath, setAt } from './paths';

/** The version of a level that a copy was made from, or undefined when it's not known. */
export type GetLevel = (link: Pick<Link, 'level' | 'revision'>) => Level | undefined;

/** The names of the components that changed, by entity. */
export type Changes = Map<Entity, Set<string>>;

/** One changed value of a copy, as its link holds it. */
export type Override = Link['overrides'][number];

export const isSameOverride = (a: Override, b: Override) =>
  a.part === b.part && a.component === b.component && isSamePath(a.path, b.path);

/**
 * Whether an override may say more than what was changed. That is so while the version of the copy
 * isn't known, when there is nothing to tell the changed properties by.
 */
const isRough = ({ part, component, path }: Override) =>
  component !== NAME &&
  (!path.length || (part === TOP_PART && component === CoreComponents.TRANSFORM));

export const hasRoughOverrides = ({ overrides }: Link) => overrides.some(isRough);

const copyOverride = ({ part, component, path }: Override): LevelOverride => ({
  part,
  component,
  path: [...path],
});

/** The entities on which the component changed since the last update. The types leave it out. */
const getDirty = (component: object) =>
  (component as { dirtyIterator(): Iterable<Entity> }).dirtyIterator();

/** What was changed in the engine since its last update. */
export function getChanges(engine: IEngine): Changes {
  const changes: Changes = new Map();
  for (const component of engine.componentsIter()) {
    const name = component.componentName;
    if (!isValue(name) && name !== NAME) continue;
    for (const entity of getDirty(component)) {
      changes.set(entity, (changes.get(entity) ?? new Set()).add(name));
    }
  }
  return changes;
}

/** The overrides of `components` of a part, as its values are now. */
function readOverrides(
  engine: IEngine,
  { link }: Copy,
  level: Level | undefined,
  changes: Map<number, Set<string> | null>,
): { overrides: LevelOverride[]; hasNewInputs: boolean } {
  const entities = toEntityMap(link);
  const tokens = createTokens(engine, entities);
  const Transform = getTransforms(engine);
  const overrides: LevelOverride[] = [];
  let hasNewInputs = false;
  for (const [part, components] of changes) {
    const entity = entities.get(part);
    if (entity === undefined || !Transform.has(entity)) continue;
    if (!level) {
      const isTop = part === TOP_PART;
      for (const component of components ?? []) {
        if (component === EditorComponentNames.LevelInstance) continue;
        if (isTop && component === NAME) continue;
        // Where the top stands is the copy's own anyway.
        const path = isTop && component === CoreComponents.TRANSFORM ? ['scale'] : [];
        overrides.push({ part, component, path });
      }
      continue;
    }
    const base = level.parts.get(part);
    if (!base) continue;
    const mine = readPart(engine, part, entity, tokens);
    overrides.push(
      ...findOverrides(
        part,
        base.values,
        mine,
        components ? [...components].filter(isValue) : undefined,
      ),
    );
    hasNewInputs ||= hasOtherInputs(
      base.values.get(EditorComponentNames.Script),
      mine.get(EditorComponentNames.Script),
    );
    if (part === TOP_PART || (components && !components.has(NAME))) continue;
    const name = getNames(engine).getOrNull(entity)?.value ?? '';
    if (!isSameName(name, base.name)) overrides.push({ part, component: NAME, path: [] });
  }
  return { overrides, hasNewInputs };
}

function writeOverrides(engine: IEngine, { top, link }: Copy, overrides: LevelOverride[]) {
  if (!isEqual(overrides, link.overrides)) getLinks(engine).getMutable(top).overrides = overrides;
}

/**
 * Notes on each copy which of its values `changes` made its own, and which it gave back. Returns
 * whether a script has other inputs than its level knows of.
 */
export function recordChanges(
  engine: IEngine,
  changes: Changes,
  getLevel: GetLevel,
  // A copy whose link changes too is being made or updated, and has its overrides already.
  written: ReadonlySet<Entity> = new Set(getDirty(getLinks(engine))),
): boolean {
  const copies = new Map<Entity, { copy: Copy; parts: Map<number, Set<string>> }>();
  for (const [entity, components] of changes) {
    const copy = findCopy(engine, entity);
    if (!copy) continue;
    const part = getPart(copy.link, entity);
    if (part === undefined) continue;
    const found = copies.get(copy.top) ?? { copy, parts: new Map() };
    found.parts.set(part, components);
    copies.set(copy.top, found);
  }
  let hasAnyNewInputs = false;
  for (const { copy, parts } of copies.values()) {
    const level = getLevel(copy.link);
    if (!level && written.has(copy.top)) continue;
    const { overrides, hasNewInputs } = readOverrides(engine, copy, level, parts);
    const others = copy.link.overrides.filter(
      item =>
        (written.has(copy.top) || !parts.get(item.part)?.has(item.component)) &&
        !overrides.some(override => isSameOverride(item, override)),
    );
    writeOverrides(engine, copy, [...others.map(copyOverride), ...overrides]);
    hasAnyNewInputs ||= hasNewInputs;
  }
  return hasAnyNewInputs;
}

/**
 * Notes everything in which the copy differs from its level, such as after an older editor.
 * Returns whether its overrides are others now.
 */
export function recordDifferences(engine: IEngine, copy: Copy, level: Level): boolean {
  const all = new Map([...level.parts.keys()].map(part => [part, null]));
  const { overrides } = readOverrides(engine, copy, level, all);
  const isFound = (item: Override) => overrides.some(override => isSameOverride(item, override));
  const known = copy.link.overrides
    .filter(item => !isRough(item) || isFound(item))
    .map(copyOverride);
  const found = overrides.filter(override => !known.some(item => isSameOverride(item, override)));
  if (!found.length && known.length === copy.link.overrides.length) return false;
  writeOverrides(engine, copy, [...known, ...found]);
  return true;
}

/** The values that `overrides` stand for, in the copy and in its level. */
export function readOverride(engine: IEngine, { link }: Copy, level: Level, override: Override) {
  const { part, component, path } = override;
  const entities = toEntityMap(link);
  const values = readPart(engine, part, entities.get(part)!, createTokens(engine, entities));
  return {
    own: getAt(values.get(component), [...path]),
    original: getAt(level.parts.get(part)?.values.get(component), [...path]),
  };
}

/** What a component of the copy would be without one of its overrides. Null when it would go. */
export function readWithout(
  engine: IEngine,
  copy: Copy,
  level: Level,
  override: Override,
): object | null {
  const { part, component, path } = override;
  const entities = toEntityMap(copy.link);
  const entity = entities.get(part)!;
  const tokens = createTokens(engine, entities);
  const { original } = readOverride(engine, copy, level, override);
  const values = readPart(engine, part, entity, tokens);
  const next = setAt(values.get(component), [...path], original);
  if (!next || next.value === undefined) return null;
  const value = next.value as object;
  const Transform = getTransforms(engine);
  if (component !== CoreComponents.TRANSFORM) {
    const platform =
      part === TOP_PART && component === CoreComponents.TWEEN && getPlatformConfig(engine, entity);
    const moved = platform
      ? movePlatformTween(platform, value, Transform.get(entity).position)
      : value;
    return tokens.write(component, moved as Json) as object;
  }
  // Where the top of a copy stands isn't one of the values of a level.
  return { ...Transform.get(entity), ...value };
}
