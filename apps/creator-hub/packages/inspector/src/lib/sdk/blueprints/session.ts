import type { Entity, IEngine, Vector3Type } from '@dcl/ecs';

import type { DataLayerRpcClient } from '../../data-layer/types';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import type { SdkContextValue } from '../context';
import { pushChild } from '../nodes';
import { onBeforeDispatch } from '../operations/before-dispatch';
import setParent from '../operations/set-parent';
import { createTokens } from '../smart-item-updates/composite';
import { isEqual } from '../smart-item-updates/merge';
import type { Blueprint } from './blueprint';
import { readBlueprint, saveBlueprint } from './blueprint';
import type { Copy } from './copies';
import { findCopy, isIntact } from './copies';
import {
  buildBlueprint,
  findCreateProblem,
  linkSelection,
  readForBlueprint,
  selectParts,
} from './create';
import { BLUEPRINTS_DIR, getNewBlueprintPath, isBlueprintPath } from './format';
import type { GetBlueprint, Override } from './overrides';
import { getChanges, isSameOverride, recordChanges } from './overrides';
import {
  getChildren,
  getLinks,
  getNames,
  getTransforms,
  getTree,
  NAME,
  readPart,
  toEntityMap,
} from './parts';
import { getAt, setAt } from './paths';
import { readInputs, refreshInputs } from './scripts';
import type { Blueprints } from './sync';
import { applySync, findLoops, planSync, syncBlueprints } from './sync';
import { createNamer, writeCopies, writeValues } from './write-copies';

type Sdk = Pick<SdkContextValue, 'engine' | 'operations'>;
type DataLayer = Pick<DataLayerRpcClient, 'getFilesList' | 'getFilesSizes' | 'importAsset'>;

export type BlueprintsState = {
  isLoaded: boolean;
  blueprints: Blueprints;
  /** The files that can't be used, with the reason. */
  problems: { path: string; message: string }[];
  /** The blueprints that contain themselves, whose insides are left as they are. */
  loops: ReadonlySet<string>;
};

/** `missing`: its blueprint is gone. `changed`: it lost or gained parts in another editor. */
export type CopyStatus = 'ok' | 'outdated' | 'changed' | 'missing';

export const EMPTY_STATE: BlueprintsState = {
  isLoaded: false,
  blueprints: new Map(),
  problems: [],
  loops: new Set(),
};

export type BlueprintSession = ReturnType<typeof createBlueprintSession>;

/** The blueprints of the open scene, and every edit of them and of their copies. */
export function createBlueprintSession({ engine, operations }: Sdk, dataLayer: DataLayer) {
  let state = EMPTY_STATE;
  const listeners = new Set<() => void>();
  const setState = (next: Partial<BlueprintsState>) => {
    state = { ...state, ...next };
    if (next.blueprints) state.loops = findLoops(next.blueprints);
    for (const listener of [...listeners]) listener();
  };

  // A copy can be behind its blueprint, and what the creator changed on it is seen against the
  // version it was made from.
  const versions = new Map<string, Blueprint>();
  const remember = (blueprints: Iterable<Blueprint>) => {
    for (const blueprint of blueprints) {
      versions.set(`${blueprint.id}:${blueprint.revision}`, blueprint);
    }
  };
  const getVersion: GetBlueprint = ({ blueprint, revision }) =>
    versions.get(`${blueprint}:${revision}`);

  // Edits wait for each other: each reads what the one before it wrote.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const writeFiles = async (files: Map<string, Uint8Array>) => {
    if (files.size) {
      await dataLayer.importAsset({ content: files, basePath: '', assetPackageName: '' });
    }
  };

  let contents = new Map<string, string>();

  /** Reads the files again. Returns the blueprints, or null when no file changed. */
  const readFiles = async () => {
    const { files: listed } = await dataLayer.getFilesSizes({ path: BLUEPRINTS_DIR, ignore: [] });
    const paths = listed.map(({ path }) => path).filter(isBlueprintPath);
    const { files } = paths.length ? await dataLayer.getFilesList({ paths }) : { files: [] };
    const next = new Map(
      files
        .filter(({ success }) => success)
        .map(({ path, content }) => [path, new TextDecoder().decode(content)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const isSame =
      state.isLoaded &&
      next.size === contents.size &&
      [...next].every(([path, text]) => contents.get(path) === text);
    if (isSame) return null;

    const before = new Map([...state.blueprints.values()].map(item => [item.path, item]));
    const blueprints = new Map<string, Blueprint>();
    const problems: BlueprintsState['problems'] = [];
    for (const [path, text] of next) {
      try {
        const known = contents.get(path) === text ? before.get(path) : undefined;
        const blueprint = known ?? readBlueprint(path, new TextEncoder().encode(text));
        const other = blueprints.get(blueprint.id);
        if (other) throw new Error(`"${other.path}" has the same id`);
        blueprints.set(blueprint.id, blueprint);
      } catch (error) {
        console.error(`Failed to read the blueprint "${path}":`, error);
        problems.push({ path, message: error instanceof Error ? error.message : `${error}` });
      }
    }
    contents = next;
    remember(blueprints.values());
    return { blueprints, problems };
  };

  /** Writes `files` and then brings the scene up to `blueprints`, as one undo step. */
  const update = async (
    blueprints: Blueprints,
    files: Map<string, Uint8Array>,
    { isFirst = false, edit = () => false }: { isFirst?: boolean; edit?: () => boolean } = {},
  ) => {
    await writeFiles(files);
    for (const [path, content] of files) contents.set(path, new TextDecoder().decode(content));
    remember(blueprints.values());
    setState({ blueprints });
    const hasEdit = edit();
    const plan = planSync(engine, blueprints);
    const { hasChanged, lostOverrides } = applySync(engine, plan, isFirst ? getVersion : undefined);
    if (lostOverrides) {
      console.warn(`${lostOverrides} changes of blueprint copies no longer have a place`);
    }
    if (hasEdit || hasChanged) await operations.dispatch();
  };

  const load = async ({ isHistory = false, areInputsNew = false } = {}) => {
    const isFirst = !state.isLoaded;
    const read = await readFiles();
    if (!read && !areInputsNew) return;
    const { blueprints, problems } = read ?? state;
    if (isHistory) {
      setState({ blueprints, problems, isLoaded: true });
      return;
    }
    const inputs =
      isFirst || areInputsNew
        ? await readInputs(
            dataLayer,
            [...blueprints.values()].map(({ engine }) => engine),
          )
        : new Map();
    const synced = syncBlueprints(blueprints, getVersion, own => refreshInputs(own, inputs));
    setState({ problems, isLoaded: true });
    await update(synced.blueprints, synced.files, { isFirst });
  };

  const getCopy = (top: Entity): { copy: Copy; blueprint: Blueprint } => {
    const link = getLinks(engine).getOrNull(top);
    const blueprint = link && state.blueprints.get(link.blueprint);
    if (!link || !blueprint) throw new Error('The blueprint of this copy is not in the scene');
    return { copy: { top, link }, blueprint };
  };

  const stopRecording = onBeforeDispatch(engine, () => {
    if (!recordChanges(engine, getChanges(engine), getVersion)) return;
    enqueue(() => load({ areInputsNew: true })).catch(error =>
      console.error('Failed to give the blueprints the new inputs of a script:', error),
    );
  });

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: stopRecording,
    /** Resolves once the edits so far are done. */
    settle: () => enqueue(async () => {}),

    /** Reads the files, and brings the copies up to date with the ones that changed. */
    load: () => enqueue(() => load()),
    /** Reads the files after an undo or a redo, which brings the copies back with them. */
    loadAfterHistory: () => enqueue(() => load({ isHistory: true })),

    getStatus({ top, link }: Copy): CopyStatus {
      const blueprint = state.blueprints.get(link.blueprint);
      if (!blueprint) return 'missing';
      if (!isIntact(engine, { top, link })) return 'changed';
      return blueprint.revision === link.revision ? 'ok' : 'outdated';
    },

    /** Makes a blueprint of the entities, which become its first copy. Returns that copy. */
    create: (chosen: readonly Entity[], name: string) =>
      enqueue(async () => {
        const problem = findCreateProblem(engine, chosen);
        if (problem) throw new Error(problem);
        const path = getNewBlueprintPath(name, [...contents.keys()]);
        const selection = selectParts(engine, chosen);
        const { blueprint, content } = buildBlueprint(engine, selection, {
          id: crypto.randomUUID(),
          name,
          path,
        });
        let top!: Entity;
        await update(
          new Map([...state.blueprints, [blueprint.id, blueprint]]),
          new Map([[path, content]]),
          {
            edit: () => {
              top = linkSelection(engine, selection, blueprint);
              operations.updateSelectedEntity(top);
              return true;
            },
          },
        );
        return top;
      }),

    /** Places a copy. The caller dispatches. */
    place(id: string, position: Vector3Type, parent: Entity = engine.RootEntity): Entity {
      const blueprint = state.blueprints.get(id);
      if (!blueprint) throw new Error('This blueprint is not in the scene');
      if (findCopy(engine, parent)) throw new Error('Nothing can be added inside a copy');
      const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
      const top = engine.addEntity();
      getTransforms(engine).create(top, { parent, position });
      getNames(engine).create(top, { value: createNamer(engine)(blueprint.name) });
      Nodes.createOrReplace(engine.RootEntity, { value: pushChild(engine, parent, top) });
      writeCopies(engine, [{ top, blueprint, link: null }]);
      operations.updateSelectedEntity(top);
      return top;
    },

    /** Gives the copy the blueprint's value back, for one override or for all of them. */
    reset: (top: Entity, override?: Override) =>
      enqueue(async () => {
        const { copy, blueprint } = getCopy(top);
        const overrides = override
          ? copy.link.overrides.filter(item => !isSameOverride(item, override))
          : [];
        writeCopies(engine, [{ top, blueprint, link: { ...copy.link, overrides } }]);
        await operations.dispatch();
      }),

    /** Makes the copy's own values the blueprint's, for one override or for all of them. */
    applyToBlueprint: (top: Entity, override?: Override) =>
      enqueue(async () => {
        const { copy, blueprint } = getCopy(top);
        if (copy.link.revision !== blueprint.revision) {
          throw new Error('Update this copy before you change its blueprint');
        }
        const applied = override ? [override] : copy.link.overrides;
        const { engine: own, nextPart } = saveBlueprint(blueprint).blueprint;
        const entities = toEntityMap(copy.link);
        const read = readForBlueprint(engine, entities);
        const sceneTokens = createTokens(engine, entities);
        const ownTokens = createTokens(
          own,
          new Map([...blueprint.parts.keys()].map(part => [part, part as Entity])),
        );
        const kept = copy.link.overrides.filter(
          item => !applied.some(other => isSameOverride(item, other)),
        );
        const changes = new Map<Entity, Set<string>>();
        for (const part of new Set(applied.map(item => item.part))) {
          const { values: before } = blueprint.parts.get(part)!;
          const clean = read(part);
          const mine = readPart(engine, part, entities.get(part)!, sceneTokens);
          const values = new Map(before);
          for (const item of applied.filter(other => other.part === part)) {
            const { component } = item;
            const path = [...item.path];
            changes.set(part as Entity, (changes.get(part as Entity) ?? new Set()).add(component));
            if (component === NAME) {
              const name = getNames(engine).get(entities.get(part)!).value;
              getNames(own).createOrReplace(part as Entity, { value: name });
              continue;
            }
            const value = getAt(clean.get(component), path);
            const next = setAt(values.get(component), path, value);
            if (next?.value === undefined) values.delete(component);
            else if (next) values.set(component, next.value);
            // What it names outside the blueprint can't go there, so it stays the copy's own.
            if (!isEqual(value, getAt(mine.get(component), path))) kept.push(item);
          }
          writeValues(own, part as Entity, values, before, ownTokens, () => 0 as Entity);
        }
        recordChanges(own, changes, getVersion, new Set());
        const saved = saveBlueprint({ ...blueprint, engine: own, nextPart });
        remember([saved.blueprint]);
        const synced = syncBlueprints(
          new Map([...state.blueprints, [blueprint.id, saved.blueprint]]),
          getVersion,
        );
        await update(
          synced.blueprints,
          new Map([[blueprint.path, saved.content], ...synced.files]),
          {
            edit: () => {
              getLinks(engine).getMutable(top).overrides = kept.map(item => ({
                ...item,
                path: [...item.path],
              }));
              return true;
            },
          },
        );
      }),

    /** Brings one copy up to date, and gives it back the parts it lost. */
    update: (top: Entity) =>
      enqueue(async () => {
        const { copy, blueprint } = getCopy(top);
        const own = new Set(toEntityMap(copy.link).values());
        const parent = (getTransforms(engine).get(top).parent ?? engine.RootEntity) as Entity;
        // What was added to the copy is the creator's work, so it moves out and stays.
        const children = getChildren(engine);
        const added = new Set(getTree(children, top).filter(entity => !own.has(entity)));
        for (const entity of added) {
          const above = getTransforms(engine).get(entity).parent as Entity;
          if (!added.has(above)) setParent(engine)(entity, parent);
        }
        writeCopies(engine, [{ top, blueprint, link: copy.link }]);
        await operations.dispatch();
      }),

    /** Turns the copy into ordinary entities. The copies inside it become copies of their own. */
    unlink: (top: Entity) =>
      enqueue(async () => {
        const link = getLinks(engine).getOrNull(top);
        if (!link) return;
        unlinkCopy(engine, { top, link });
        await operations.dispatch();
      }),
  };
}

function unlinkCopy(engine: IEngine, { top, link }: Copy) {
  const Links = getLinks(engine);
  const entities = toEntityMap(link);
  Links.deleteFrom(top);
  for (const [entity, inner] of [...engine.getEntitiesWith(Links)]) {
    if (findCopy(engine, entity)?.top !== entity) continue;
    const parts = new Map(inner.parts.map(item => [item.entity as Entity, item.part]));
    const moved = link.overrides.flatMap(({ part, component, path }) => {
      const innerPart = parts.get(entities.get(part)!);
      return innerPart === undefined ? [] : [{ part: innerPart, component, path: [...path] }];
    });
    const added = moved.filter(
      override => !inner.overrides.some(other => isSameOverride(other, override)),
    );
    if (added.length) Links.getMutable(entity).overrides.push(...added);
  }
}
