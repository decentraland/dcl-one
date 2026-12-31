import type { Entity, IEngine } from '@dcl/ecs';
import type { Actions, Script } from '@dcl/asset-packs';
import { ComponentName } from '@dcl/asset-packs';

import type { Json } from '../../smart-item-updates/merge';
import { isEqual } from '../../smart-item-updates/merge';
import type { Level } from '../level';
import { openLevel, saveLevel, toFile } from '../level';
import { getLinks, LEVEL_INSTANCE } from '../links';
import { getLwwComponent } from '../parts';
import type { Levels } from '../sync';
import { contains } from '../sync';
import { mapComponentFiles, mapComposite } from './component-files';

const versionKey = ({ level, revision }: { level: string; revision: string }) =>
  `${level}:${revision}`;

/** The levels among `ids`, each after the ones it has copies of. */
export function sortLevels(levels: Levels, ids: Iterable<string>): Level[] {
  const wanted = new Set(ids);
  const sorted = new Set<Level>();
  const visit = (id: string, above: readonly string[]) => {
    const level = levels.get(id);
    if (!level || sorted.has(level) || above.includes(id)) return;
    for (const used of level.uses) visit(used, [...above, id]);
    if (wanted.has(id)) sorted.add(level);
  };
  for (const id of wanted) visit(id, []);
  return [...sorted];
}

/**
 * The same levels with their files elsewhere, in the given order: each after the ones it has copies
 * of. The path of a file is part of what a level is, so each gets another revision, and so do the
 * links to it inside the others.
 */
export function relocateLevels(
  levels: readonly Level[],
  mapPath: (text: string) => string,
  getPath: (level: Level) => string = ({ path }) => path,
): Level[] {
  const revisions = new Map<string, string>();
  return levels.map(level => {
    const file = toFile(level);
    const composite = mapComposite(file.composite, (component, value) => {
      const mapped = mapComponentFiles(component, value, mapPath);
      if (component !== LEVEL_INSTANCE) return mapped;
      const link = mapped as { level: string; revision: string };
      return { ...link, revision: revisions.get(versionKey(link)) ?? link.revision };
    });
    const moved = openLevel(getPath(level), { ...file, composite });
    revisions.set(versionKey({ level: level.id, revision: level.revision }), moved.revision);
    return moved;
  });
}

/** The levels in which a script got another path, and the versions their copies are of now. */
export type ScriptMove = {
  levels: Levels;
  /** The ones that changed, by the version they were. */
  versions: ReadonlyMap<string, Level>;
  /** Does the same to the copies in the scene. The caller dispatches. */
  applyTo: (engine: IEngine) => void;
};

/**
 * Gives scripts of the levels `ids` another path, there and in every copy. What was changed on a
 * copy is told by the path of its script, so it would be lost if only the level said the new one.
 */
export function moveScripts(
  levels: Levels,
  ids: ReadonlySet<string>,
  paths: ReadonlyMap<string, string>,
): ScriptMove {
  const versions = new Map<string, Level>();
  if (!paths.size) return { levels, versions, applyTo: () => {} };

  const isAffected = (id: string) =>
    ids.has(id) || [...ids].some(inner => contains(levels, id, inner));
  const next = new Map(levels);
  for (const level of sortLevels(levels, [...levels.keys()].filter(isAffected))) {
    // In an engine of its own: the one of the level is still in use when something goes wrong.
    const { engine } = saveLevel(level).level;
    moveInEngine(engine, ids, paths, versions, ids.has(level.id));
    const { level: moved } = saveLevel({ ...level, engine });
    versions.set(versionKey({ level: level.id, revision: level.revision }), moved);
    next.set(level.id, moved);
  }
  return {
    levels: next,
    versions,
    applyTo: engine => moveInEngine(engine, ids, paths, versions, false),
  };
}

function moveInEngine(
  engine: IEngine,
  ids: ReadonlySet<string>,
  paths: ReadonlyMap<string, string>,
  versions: ReadonlyMap<string, Level>,
  isAll: boolean,
) {
  const Links = getLinks(engine);
  const links = [...engine.getEntitiesWith(Links)];
  const own = new Set(
    links.flatMap(([, { level, parts }]) =>
      ids.has(level) ? parts.map(({ entity }) => entity as Entity) : [],
    ),
  );
  const isMoved = (entity: Entity) => isAll || own.has(entity);
  const map = (text: string) => paths.get(text) ?? text;

  for (const name of [ComponentName.SCRIPT, ComponentName.ACTIONS]) {
    const component = getLwwComponent(engine, name);
    if (!component) continue;
    for (const [entity, value] of [...engine.getEntitiesWith(component)]) {
      if (!isMoved(entity)) continue;
      const moved = mapComponentFiles(name, structuredClone(value) as Script | Actions, map);
      if (!isEqual(moved, value as Json)) component.createOrReplace(entity, moved);
    }
  }
  for (const [entity, link] of links) {
    const inner = new Map(link.parts.map(({ part, entity }) => [part, entity as Entity]));
    const { overrides } = mapComponentFiles(LEVEL_INSTANCE, structuredClone(link), map) as {
      overrides: { part: number; component: string; path: string[] }[];
    };
    const next = {
      ...structuredClone(link),
      revision: versions.get(versionKey(link))?.revision ?? link.revision,
      overrides: overrides.map((override, index) =>
        isMoved(inner.get(override.part)!) ? override : structuredClone(link.overrides[index]),
      ),
    };
    if (!isEqual(next, link)) Links.createOrReplace(entity, next as never);
  }
}
