import type { Entity, IEngine } from '@dcl/ecs';
import { Composite, EntityMappingMode } from '@dcl/ecs';
import {
  VERSIONS_REGISTRY as ASSET_PACKS_VERSIONS,
  migrateAll as migrateAssetPacksComponents,
} from '@dcl/asset-packs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { dumpEngineToComposite } from '../../data-layer/host/utils/engine-to-composite';
import { CoreComponents } from '../components';
import {
  VERSIONS_REGISTRY as INSPECTOR_VERSIONS,
  migrateAll as migrateInspectorComponents,
} from '../components/versioning/registry';
import type { EntityValues } from '../smart-item-updates/composite';
import { createTokens } from '../smart-item-updates/composite';
import type { CompositeJson, LevelFile } from './format';
import {
  FIRST_PART,
  getRevision,
  LevelFormatError,
  parseLevelFile,
  writeLevelFile,
} from './format';
import { getChildren, getLinks, getTree } from './links';
import { getNames, readPart, TOP_PART } from './parts';

export type Part = {
  /** Null for the top. */
  parent: number | null;
  name: string;
  children: number[];
  values: EntityValues;
};

export type Level = {
  id: string;
  name: string;
  path: string;
  revision: string;
  nextPart: number;
  /** Its parts as a scene of their own, each the entity of its number. */
  engine: IEngine;
  /** Each part after its parent. */
  parts: Map<number, Part>;
  /** The ids of the levels that it has copies of. */
  uses: Set<string>;
};

/** The names of the components that an older editor wrote, before they got new fields. */
const OLD_VERSIONS = new Set(
  [...Object.values(ASSET_PACKS_VERSIONS), ...Object.values(INSPECTOR_VERSIONS)].flatMap(versions =>
    versions.slice(0, -1).map(({ versionName }) => versionName),
  ),
);

function loadComposite(composite: CompositeJson): IEngine {
  const { engine } = createEngineContext();
  Composite.instance(
    engine,
    { src: 'level', composite: Composite.fromJson(composite) },
    { getCompositeOrNull: () => null },
    {
      entityMapping: {
        type: EntityMappingMode.EMM_DIRECT_MAPPING,
        getCompositeEntity: entity => entity as Entity,
      },
    },
  );
  migrateComponents(engine, composite);
  return engine;
}

/** Gives the components of `composite`, which are in the engine, the fields they have now. */
export function migrateComponents(engine: IEngine, { components }: CompositeJson) {
  if (!components.some(({ name }) => OLD_VERSIONS.has(name))) return;
  migrateAssetPacksComponents(engine);
  migrateInspectorComponents(engine);
}

/** What copies are made of. Read again after a change to the engine of a level. */
function readParts(engine: IEngine): Pick<Level, 'parts' | 'uses'> {
  const children = getChildren(engine);
  const Names = getNames(engine);
  const tops = children.get(engine.RootEntity) ?? [];
  if (tops.length !== 1 || (tops[0] as number) !== TOP_PART) {
    throw new LevelFormatError('The level needs one entity that holds all the others');
  }
  const entities = getTree(children, tops[0]);
  const tokens = createTokens(engine, new Map(entities.map(entity => [entity, entity])));
  const parts = new Map<number, Part>();
  for (const entity of entities) {
    parts.set(entity, {
      parent: null,
      name: Names.getOrNull(entity)?.value ?? '',
      children: children.get(entity) ?? [],
      values: readPart(engine, entity, entity, tokens),
    });
  }
  for (const [part, { children }] of parts) {
    for (const child of children) parts.get(child)!.parent = part;
  }
  const Links = getLinks(engine);
  const uses = new Set([...engine.getEntitiesWith(Links)].map(([, { level }]) => level));
  return { parts, uses };
}

export function openLevel(path: string, file: LevelFile): Level {
  const engine = loadComposite(file.composite);
  const { parts, uses } = readParts(engine);
  return {
    id: file.id,
    name: file.name,
    path,
    revision: getRevision(file.composite),
    // A number given out twice would tie the parts of copies to the wrong entities.
    nextPart: Math.max(file.nextPart, FIRST_PART, ...[...parts.keys()].map(part => part + 1)),
    engine,
    parts,
    uses,
  };
}

export const readLevel = (path: string, content: Uint8Array) =>
  openLevel(path, parseLevelFile(new TextDecoder().decode(content)));

/** The file for the contents of the engine, and the level as that file gives it back. */
export function saveLevel({
  id,
  name,
  path,
  nextPart,
  engine,
}: Pick<Level, 'id' | 'name' | 'path' | 'nextPart' | 'engine'>): {
  level: Level;
  content: Uint8Array;
} {
  const composite = Composite.toJson(dumpEngineToComposite(engine, 'json')) as CompositeJson;
  composite.components = composite.components.filter(
    component => component.name !== CoreComponents.NETWORK_ENTITY,
  );
  const text = writeLevelFile({ id, name, nextPart, composite });
  return {
    level: openLevel(path, parseLevelFile(text)),
    content: new TextEncoder().encode(text),
  };
}

/** The same level as one with another id, name or path, which its file then says as well. */
export function copyLevel(level: Level, changes: Partial<Pick<Level, 'id' | 'name' | 'path'>>) {
  // In an engine of its own: this one is still in use when the file can't be written.
  const { level: next } = saveLevel({ ...level, ...changes });
  getNames(next.engine).createOrReplace(TOP_PART as Entity, { value: next.name });
  return saveLevel(next);
}

/** What is in the engine of the level now, as its file has it. */
export function toFile({ id, name, nextPart, engine }: Level): LevelFile {
  const { content } = saveLevel({ id, name, path: '', nextPart, engine });
  return parseLevelFile(new TextDecoder().decode(content));
}
