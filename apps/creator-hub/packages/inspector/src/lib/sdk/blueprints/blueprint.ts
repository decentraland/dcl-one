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
import type { BlueprintFile, CompositeJson } from './format';
import {
  BlueprintFormatError,
  FIRST_PART,
  getRevision,
  parseBlueprintFile,
  writeBlueprintFile,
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

export type Blueprint = {
  id: string;
  name: string;
  path: string;
  revision: string;
  nextPart: number;
  /** Its parts as a scene of their own, each the entity of its number. */
  engine: IEngine;
  /** Each part after its parent. */
  parts: Map<number, Part>;
  /** The ids of the blueprints that it has copies of. */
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
    { src: 'blueprint', composite: Composite.fromJson(composite) },
    { getCompositeOrNull: () => null },
    {
      entityMapping: {
        type: EntityMappingMode.EMM_DIRECT_MAPPING,
        getCompositeEntity: entity => entity as Entity,
      },
    },
  );
  if (composite.components.some(({ name }) => OLD_VERSIONS.has(name))) {
    migrateAssetPacksComponents(engine);
    migrateInspectorComponents(engine);
  }
  return engine;
}

/** What copies are made of. Read again after a change to the engine of a blueprint. */
function readParts(engine: IEngine): Pick<Blueprint, 'parts' | 'uses'> {
  const children = getChildren(engine);
  const Names = getNames(engine);
  const tops = children.get(engine.RootEntity) ?? [];
  if (tops.length !== 1 || (tops[0] as number) !== TOP_PART) {
    throw new BlueprintFormatError('The blueprint needs one entity that holds all the others');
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
  const uses = new Set([...engine.getEntitiesWith(Links)].map(([, { blueprint }]) => blueprint));
  return { parts, uses };
}

export function openBlueprint(path: string, file: BlueprintFile): Blueprint {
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

export const readBlueprint = (path: string, content: Uint8Array) =>
  openBlueprint(path, parseBlueprintFile(new TextDecoder().decode(content)));

/** The file for the contents of the engine, and the blueprint as that file gives it back. */
export function saveBlueprint({
  id,
  name,
  path,
  nextPart,
  engine,
}: Pick<Blueprint, 'id' | 'name' | 'path' | 'nextPart' | 'engine'>): {
  blueprint: Blueprint;
  content: Uint8Array;
} {
  const composite = Composite.toJson(dumpEngineToComposite(engine, 'json')) as CompositeJson;
  composite.components = composite.components.filter(
    component => component.name !== CoreComponents.NETWORK_ENTITY,
  );
  const text = writeBlueprintFile({ id, name, nextPart, composite });
  return {
    blueprint: openBlueprint(path, parseBlueprintFile(text)),
    content: new TextEncoder().encode(text),
  };
}

/** The same blueprint as one with another id, name or path, which its file then says as well. */
export function copyBlueprint(
  blueprint: Blueprint,
  changes: Partial<Pick<Blueprint, 'id' | 'name' | 'path'>>,
) {
  // In an engine of its own: this one is still in use when the file can't be written.
  const { blueprint: next } = saveBlueprint({ ...blueprint, ...changes });
  getNames(next.engine).createOrReplace(TOP_PART as Entity, { value: next.name });
  return saveBlueprint(next);
}
