import type { Entity, IEngine } from '@dcl/ecs';

import type { Blueprint } from './blueprint';
import { saveBlueprint } from './blueprint';
import type { Copy } from './copies';
import { findCopies, isIntact } from './copies';
import type { GetBlueprint } from './overrides';
import { hasRoughOverrides, recordDifferences } from './overrides';
import { writeCopies } from './write-copies';
import { getChildren, getLinks } from './links';

export type Blueprints = ReadonlyMap<string, Blueprint>;

export type Sync = {
  /** The copies that are behind their blueprint and can follow it. */
  outdated: { copy: Copy; blueprint: Blueprint }[];
  /** The copies whose blueprint is as it was, where only new overrides are to be noted. */
  current: { copy: Copy; blueprint: Blueprint }[];
  /** How many parts the outdated ones get. */
  added: number;
  /** The blueprints whose copies would get more parts than `limit`, and stay as they are. */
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
  blueprints: Blueprints,
  getVersion: GetBlueprint,
  limit = MAX_ADDED_PARTS,
): Sync {
  const plan: Sync = { outdated: [], current: [], added: 0, skipped: new Set() };
  const children = getChildren(engine);
  for (const copy of findCopies(engine)) {
    const blueprint = blueprints.get(copy.link.blueprint);
    if (!blueprint || !isIntact(engine, copy, getVersion(copy.link), children)) continue;
    const isCurrent = copy.link.revision === blueprint.revision;
    plan[isCurrent ? 'current' : 'outdated'].push({ copy, blueprint });
    if (!isCurrent) plan.added += Math.max(blueprint.parts.size - copy.link.parts.length, 0);
  }
  if (plan.added <= limit) return plan;
  const skipped = new Set(plan.outdated.map(({ blueprint }) => blueprint.id));
  return { ...plan, outdated: [], added: 0, skipped };
}

/**
 * Brings the copies up to date. `isOpening` first notes what an editor without blueprints changed
 * on them. The caller dispatches.
 */
export function applySync(
  engine: IEngine,
  { current, outdated }: Pick<Sync, 'current' | 'outdated'>,
  getVersion: GetBlueprint,
  { isOpening, addEntity }: { isOpening: boolean; addEntity?: () => Entity },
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
    outdated.map(({ copy: { top }, blueprint }) => ({ top, link: Links.get(top), blueprint })),
    addEntity,
  );
  return { hasChanged, lostOverrides };
}

/** Whether `from` has a copy of `to` in it, through others or not. */
export function contains(
  blueprints: Blueprints,
  from: string,
  to: string,
  seen = new Set<string>(),
): boolean {
  return [...(blueprints.get(from)?.uses ?? [])].some(id => {
    if (id === to) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return contains(blueprints, id, to, seen);
  });
}

/** The blueprints that contain themselves. */
export const findLoops = (blueprints: Blueprints): Set<string> =>
  new Set([...blueprints.keys()].filter(id => contains(blueprints, id, id)));

/**
 * Brings the blueprints inside other blueprints up to date, from the innermost out. `refresh` can
 * change the engine of each first, and says whether it did. Returns all of them, and the files of
 * the ones that changed by their path. The given ones stay as they are, for a save that fails.
 * `skipped`: the ones with copies in others that would get too many parts.
 */
export function syncBlueprints(
  blueprints: Blueprints,
  getVersion: GetBlueprint,
  refresh?: (engine: IEngine) => boolean,
): { blueprints: Blueprints; files: Map<string, Uint8Array>; skipped: Set<string> } {
  const loops = findLoops(blueprints);
  const synced = new Map<string, Blueprint>();
  const files = new Map<string, Uint8Array>();
  const skipped = new Set<string>();
  let limit = MAX_ADDED_PARTS;
  const visit = (id: string) => {
    const blueprint = blueprints.get(id);
    if (!blueprint || synced.has(id)) return;
    if (!loops.has(id)) for (const used of blueprint.uses) visit(used);
    const canFollow = blueprint.uses.size > 0 && !loops.has(id);
    if (!canFollow && !refresh) {
      synced.set(id, blueprint);
      return;
    }
    let { nextPart } = blueprint;
    const { engine } = saveBlueprint(blueprint).blueprint;
    const plan = canFollow
      ? planSync(engine, synced, getVersion, limit)
      : { current: [], outdated: [], added: 0, skipped: [] };
    limit -= plan.added;
    for (const id of plan.skipped) skipped.add(id);
    const { hasChanged } = applySync(engine, plan, getVersion, {
      isOpening: true,
      addEntity: () => nextPart++ as Entity,
    });
    if (!refresh?.(engine) && !hasChanged) {
      synced.set(id, blueprint);
      return;
    }
    const saved = saveBlueprint({ ...blueprint, engine, nextPart });
    const isSame = saved.blueprint.revision === blueprint.revision;
    synced.set(id, isSame ? blueprint : saved.blueprint);
    if (!isSame) files.set(blueprint.path, saved.content);
  };
  for (const id of blueprints.keys()) visit(id);
  return {
    blueprints: new Map([...blueprints.keys()].map(id => [id, synced.get(id)!])),
    files,
    skipped,
  };
}
