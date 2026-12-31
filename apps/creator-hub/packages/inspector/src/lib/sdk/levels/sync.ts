import type { Entity, IEngine } from '@dcl/ecs';

import type { Level } from './level';
import { saveLevel } from './level';
import type { Copy } from './copies';
import { findCopies, isIntact } from './copies';
import type { GetLevel } from './overrides';
import { hasRoughOverrides, recordDifferences } from './overrides';
import { writeCopies } from './write-copies';
import { getChildren, getLinks, getTransforms } from './links';
import { getInnerPartNumber } from './part-numbers';

export type Levels = ReadonlyMap<string, Level>;

export type Sync = {
  /** The copies that are behind their level and can follow it. */
  outdated: { copy: Copy; level: Level }[];
  /** The copies whose level is as it was, where only new overrides are to be noted. */
  current: { copy: Copy; level: Level }[];
  /** How many parts the outdated ones get. */
  added: number;
  /** The levels whose copies would get more parts than `limit`, and stay as they are. */
  skipped: Set<string>;
};

/**
 * How many parts copies can get at once. A few small files, each with copies of the one before, can
 * ask for millions, which would stop the editor every time the scene opens.
 */
const MAX_ADDED_PARTS = 20_000;

/** Sorts the copies of an engine. One that lost or gained parts is left for the creator. */
export function planSync(
  engine: IEngine,
  levels: Levels,
  getVersion: GetLevel,
  limit = MAX_ADDED_PARTS,
): Sync {
  const plan: Sync = { outdated: [], current: [], added: 0, skipped: new Set() };
  const children = getChildren(engine);
  for (const copy of findCopies(engine)) {
    const level = levels.get(copy.link.level);
    if (!level || !isIntact(engine, copy, getVersion(copy.link), children)) continue;
    const isCurrent = copy.link.revision === level.revision;
    plan[isCurrent ? 'current' : 'outdated'].push({ copy, level });
    if (!isCurrent) plan.added += Math.max(level.parts.size - copy.link.parts.length, 0);
  }
  if (plan.added <= limit) return plan;
  const skipped = new Set(plan.outdated.map(({ level }) => level.id));
  return { ...plan, outdated: [], added: 0, skipped };
}

/**
 * Brings the copies up to date. `isOpening` first notes what an editor without levels changed
 * on them. The caller dispatches.
 */
export function applySync(
  engine: IEngine,
  { current, outdated }: Pick<Sync, 'current' | 'outdated'>,
  getVersion: GetLevel,
  {
    isOpening,
    addEntity,
  }: { isOpening: boolean; addEntity?: (top: Entity, part: number) => Entity },
): { hasChanged: boolean; lostOverrides: number } {
  let hasChanged = outdated.length > 0;
  for (const { copy } of [...current, ...outdated]) {
    if (!isOpening && !hasRoughOverrides(copy.link)) continue;
    const version = getVersion(copy.link);
    if (version && recordDifferences(engine, copy, version)) hasChanged = true;
  }
  const Links = getLinks(engine);
  const lostOverrides = writeCopies(
    engine,
    outdated.map(({ copy: { top }, level }) => ({ top, link: Links.get(top), level })),
    addEntity,
  );
  return { hasChanged, lostOverrides };
}

/** Whether `from` has a copy of `to` in it, through others or not. */
export function contains(
  levels: Levels,
  from: string,
  to: string,
  seen = new Set<string>(),
): boolean {
  return [...(levels.get(from)?.uses ?? [])].some(id => {
    if (id === to) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return contains(levels, id, to, seen);
  });
}

/** The levels that contain themselves. */
export const findLoops = (levels: Levels): Set<string> =>
  new Set([...levels.keys()].filter(id => contains(levels, id, id)));

/**
 * Brings the levels inside other levels up to date, from the innermost out. `refresh` can
 * change the engine of each first, and says whether it did. Returns all of them, and the files of
 * the ones that changed by their path. The given ones stay as they are, for a save that fails.
 * `skipped`: the ones with copies in others that would get too many parts.
 */
export function syncLevels(
  levels: Levels,
  getVersion: GetLevel,
  refresh?: (engine: IEngine) => boolean,
): { levels: Levels; files: Map<string, Uint8Array>; skipped: Set<string> } {
  const loops = findLoops(levels);
  const synced = new Map<string, Level>();
  const files = new Map<string, Uint8Array>();
  const skipped = new Set<string>();
  let limit = MAX_ADDED_PARTS;
  const visit = (id: string) => {
    const level = levels.get(id);
    if (!level || synced.has(id)) return;
    if (!loops.has(id)) for (const used of level.uses) visit(used);
    const canFollow = level.uses.size > 0 && !loops.has(id);
    if (!canFollow && !refresh) {
      synced.set(id, level);
      return;
    }
    const { engine } = saveLevel(level).level;
    const plan = canFollow
      ? planSync(engine, synced, getVersion, limit)
      : { current: [], outdated: [], added: 0, skipped: [] };
    limit -= plan.added;
    for (const id of plan.skipped) skipped.add(id);
    const { hasChanged } = applySync(engine, plan, getVersion, {
      isOpening: true,
      addEntity: (top, part) =>
        getInnerPartNumber(top, part, number =>
          getTransforms(engine).has(number as Entity),
        ) as Entity,
    });
    if (!refresh?.(engine) && !hasChanged) {
      synced.set(id, level);
      return;
    }
    const saved = saveLevel({ ...level, engine });
    const isSame = saved.level.revision === level.revision;
    synced.set(id, isSame ? level : saved.level);
    if (!isSame) files.set(level.path, saved.content);
  };
  for (const id of levels.keys()) visit(id);
  return {
    levels: new Map([...levels.keys()].map(id => [id, synced.get(id)!])),
    files,
    skipped,
  };
}
