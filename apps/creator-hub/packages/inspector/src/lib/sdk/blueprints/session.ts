import type { Entity, IEngine, Vector3Type } from '@dcl/ecs';

import { removeAssetFiles } from '../../data-layer/remove-assets';
import type { DataLayerRpcClient } from '../../data-layer/types';
import type { EditorComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import type { SdkContextValue } from '../context';
import { pushChild } from '../nodes';
import { onBeforeDispatch } from '../operations/before-dispatch';
import setParent from '../operations/set-parent';
import { getTop } from '../stage';
import { createTokens } from '../smart-item-updates/composite';
import type { Json } from '../smart-item-updates/merge';
import { isEqual } from '../smart-item-updates/merge';
import type { Blueprint } from './blueprint';
import { copyBlueprint, readBlueprint, saveBlueprint } from './blueprint';
import type { Clip } from './clipboard';
import { pasteEntities } from './clipboard';
import type { Copy } from './copies';
import { findCopies, findCopy, findMovedParts, isIntact } from './copies';
import {
  buildBlueprint,
  findCreateProblem,
  linkSelection,
  readForBlueprint,
  selectParts,
} from './create';
import { BLUEPRINTS_DIR, getNewBlueprintPath, isBlueprintPath } from './format';
import type { GetBlueprint, Override } from './overrides';
import { getChanges, isSameOverride, recordChanges, recordDifferences } from './overrides';
import { getChildren, getLinks, getTransforms, getTree, toEntityMap } from './links';
import { getNames, NAME, readPart } from './parts';
import { getAt, setAt } from './paths';
import { readInputs, refreshInputs } from './scripts';
import type { Blueprints } from './sync';
import { guardParts } from './switch';
import { applySync, contains, findLoops, planSync, syncBlueprints } from './sync';
import { createNamer, writeCopies, writeValues } from './write-copies';

type Sdk = Pick<SdkContextValue, 'engine' | 'operations'>;
type DataLayer = Pick<
  DataLayerRpcClient,
  'getFilesList' | 'getFilesSizes' | 'importAsset' | 'removeAsset' | 'removeAssets'
>;

export type BlueprintsState = {
  isLoaded: boolean;
  blueprints: Blueprints;
  /** The files that can't be used, with the reason. */
  problems: { path: string; message: string }[];
  /** The blueprints that contain themselves, whose insides are left as they are. */
  loops: ReadonlySet<string>;
  /** The blueprints with copies that would get too many parts at once, and stay as they are. */
  skipped: ReadonlySet<string>;
};

/** `missing`: its blueprint is gone. `changed`: another editor added, deleted or moved parts. */
export type CopyStatus = 'ok' | 'outdated' | 'changed' | 'missing';

export const EMPTY_STATE: BlueprintsState = {
  isLoaded: false,
  blueprints: new Map(),
  problems: [],
  loops: new Set(),
  skipped: new Set(),
};

export type BlueprintSession = ReturnType<typeof createBlueprintSession>;

/**
 * The blueprints of the open scene, and every edit of them and of their copies. `within`: the
 * engine holds the blueprint with that id, which can't get a copy of itself.
 */
export function createBlueprintSession(
  { engine, operations }: Sdk,
  dataLayer: DataLayer,
  { within }: { within?: string } = {},
) {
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

  type Contents = ReadonlyMap<string, string | null>;
  /** The text of each blueprint's file, or null when it couldn't be read. */
  let contents: Contents = new Map();
  /** Those with such copies inside other blueprints. */
  let skippedInside: ReadonlySet<string> = new Set();

  type Read = Pick<BlueprintsState, 'blueprints' | 'problems'> & { contents: Contents };

  /** Reads the files again. Returns what is in them, or null when no file changed. */
  const readFiles = async (): Promise<Read | null> => {
    const { files: listed } = await dataLayer.getFilesSizes({ path: BLUEPRINTS_DIR, ignore: [] });
    const paths = listed.map(({ path }) => path).filter(isBlueprintPath);
    const { files } = paths.length ? await dataLayer.getFilesList({ paths }) : { files: [] };
    const next = new Map(
      files
        .map(
          ({ path, content, success }) =>
            [path, success ? new TextDecoder().decode(content) : null] as const,
        )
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
        if (text === null) throw new Error('the file can’t be read');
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
    remember(blueprints.values());
    return { blueprints, problems, contents: next };
  };

  /**
   * Writes `files` and then brings the scene up to `blueprints`, as one undo step. Nothing changes
   * when the files can't be written.
   */
  const update = async (
    blueprints: Blueprints,
    files: Map<string, Uint8Array>,
    {
      edit,
      read,
      skipped = skippedInside,
    }: { edit?: () => void; read?: Read; skipped?: ReadonlySet<string> } = {},
  ) => {
    const isOpening = !state.isLoaded;
    if (files.size) {
      const editFollows = !!edit || planSync(engine, blueprints, getVersion).outdated.length > 0;
      await dataLayer.importAsset({
        content: files,
        basePath: '',
        assetPackageName: '',
        editFollows,
      });
    }
    const written = [...files].map(
      ([path, content]) => [path, new TextDecoder().decode(content)] as const,
    );
    contents = new Map([...(read?.contents ?? contents), ...written]);
    remember(blueprints.values());
    setState({ blueprints, problems: read?.problems ?? state.problems, isLoaded: true });
    edit?.();
    const plan = planSync(engine, blueprints, getVersion);
    skippedInside = skipped;
    if (skipped.size || plan.skipped.size || state.skipped.size) {
      setState({ skipped: new Set([...skipped, ...plan.skipped]) });
    }
    const { hasChanged, lostOverrides } = applySync(engine, plan, getVersion, { isOpening });
    if (lostOverrides) {
      console.warn(`${lostOverrides} changes of blueprint copies no longer have a place`);
    }
    if (edit || hasChanged) await operations.dispatch();
  };

  const load = async ({ isHistory = false, areInputsNew = false } = {}) => {
    const isFirst = !state.isLoaded;
    const read = await readFiles();
    if (!read && !areInputsNew) return;
    const { blueprints } = read ?? state;
    if (isHistory && !isFirst) {
      if (!read) return;
      contents = read.contents;
      setState({ blueprints, problems: read.problems, isLoaded: true });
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
    const { skipped } = synced;
    await update(synced.blueprints, synced.files, { read: read ?? undefined, skipped });
  };

  const getCopy = (top: Entity): { copy: Copy; blueprint: Blueprint } => {
    const link = getLinks(engine).getOrNull(top);
    const blueprint = link && state.blueprints.get(link.blueprint);
    if (!link || !blueprint) throw new Error('The blueprint of this copy is not in the scene');
    return { copy: { top, link }, blueprint };
  };

  /** The copy and its blueprint, whose values can only be told apart part by part. */
  const getIntactCopy = (top: Entity) => {
    const found = getCopy(top);
    if (isIntact(engine, found.copy, getVersion(found.copy.link))) return found;
    throw new Error('Repair this copy first: it has other parts than its blueprint');
  };

  const getBlueprint = (id: string): Blueprint => {
    const blueprint = state.blueprints.get(id);
    if (!blueprint) throw new Error('This blueprint is not in the scene');
    return blueprint;
  };

  const canPlace = (id: string) =>
    within === undefined || (id !== within && !contains(state.blueprints, id, within));

  let close!: () => void;
  const closed = new Promise<void>(resolve => (close = resolve));
  const letGo = guardParts(engine);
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
    dispose() {
      stopRecording();
      letGo();
      close();
    },
    /**
     * Resolves once the edits so far are done, or the session is closed: a request that a lost
     * connection took along never ends.
     */
    settle: () => Promise.race([enqueue(async () => {}), closed]),

    /** Reads the files, and brings the copies up to date with the ones that changed. */
    load: () => enqueue(() => load()),
    /** Reads the files after an undo or a redo, which brings the copies back with them. */
    loadAfterHistory: () => enqueue(() => load({ isHistory: true })),

    getStatus({ top, link }: Copy): CopyStatus {
      const blueprint = state.blueprints.get(link.blueprint);
      if (!blueprint) return 'missing';
      if (!isIntact(engine, { top, link }, getVersion(link))) return 'changed';
      return blueprint.revision === link.revision ? 'ok' : 'outdated';
    },

    /** The blueprint that `create` would make of the entities. Nothing changes yet. */
    draft: (chosen: readonly Entity[], name: string): Blueprint =>
      buildBlueprint(engine, selectParts(engine, chosen), {
        id: crypto.randomUUID(),
        name,
        path: '',
      }).blueprint,

    /** Makes a blueprint of the entities, which become its first copy. Returns that copy. */
    create: (chosen: readonly Entity[], name: string) =>
      enqueue(async () => {
        const problem = findCreateProblem(engine, chosen);
        if (problem) throw new Error(problem);
        // Which names are taken is only known once the files were read.
        if (!state.isLoaded) await load();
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
            },
          },
        );
        return top;
      }),

    canPlace,

    /** Writes a blueprint that was edited, and brings its copies up to date. */
    save: (blueprint: Blueprint) =>
      enqueue(async () => {
        const { blueprint: saved, content } = saveBlueprint(blueprint);
        remember([saved]);
        const synced = syncBlueprints(
          new Map([...state.blueprints, [saved.id, saved]]),
          getVersion,
        );
        const files = new Map([[saved.path, content], ...synced.files]);
        await update(synced.blueprints, files, { skipped: synced.skipped });
      }),

    /**
     * Gives the blueprint another name, and leaves the names of its copies as they are. `edit`: what
     * else changes in the engine, in the same undo step.
     */
    rename: (id: string, name: string, edit?: () => void) =>
      enqueue(async () => {
        const { blueprint, content } = copyBlueprint(getBlueprint(id), { name });
        await update(
          new Map([...state.blueprints, [id, blueprint]]),
          new Map([[blueprint.path, content]]),
          { edit },
        );
      }),

    /** Makes another blueprint with the same contents. Returns its id. */
    duplicate: (id: string) =>
      enqueue(async () => {
        const original = getBlueprint(id);
        const names = new Set([...state.blueprints.values()].map(({ name }) => name));
        const name = getCopyName(original.name, names);
        const { blueprint, content } = copyBlueprint(original, {
          id: crypto.randomUUID(),
          name,
          path: getNewBlueprintPath(name, [...contents.keys()]),
        });
        await update(
          new Map([...state.blueprints, [blueprint.id, blueprint]]),
          new Map([[blueprint.path, content]]),
        );
        return blueprint.id;
      }),

    /** Deletes the blueprint. Its copies stay, as ordinary entities. Returns those. */
    remove: (id: string) =>
      enqueue(async () => {
        const { name, path } = getBlueprint(id);
        const user = [...state.blueprints.values()].find(({ uses }) => uses.has(id));
        if (user)
          throw new Error(`${name} is used inside ${user.name}. Take it out of there first`);
        const copies = findCopies(engine).filter(({ link }) => link.blueprint === id);
        const { error } = await removeAssetFiles(dataLayer, [path], {
          editFollows: copies.length > 0,
        });
        if (error) throw new Error(`${name} was not deleted`, { cause: error });
        contents = new Map([...contents].filter(([other]) => other !== path));
        setState({
          blueprints: new Map([...state.blueprints].filter(([other]) => other !== id)),
        });
        for (const copy of copies) unlinkCopy(engine, copy);
        if (copies.length) await operations.dispatch();
        return copies.map(({ top }) => top);
      }),

    /** Places a copy. The caller dispatches. */
    place(id: string, position: Vector3Type, parent: Entity = engine.RootEntity): Entity {
      const blueprint = getBlueprint(id);
      if (!canPlace(id)) throw new Error('A blueprint can’t have a copy of itself inside');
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

    /** Adds what was copied, also from another tab, as one undo step. */
    paste: (clip: Clip) =>
      enqueue(async () => {
        if (!state.isLoaded) await load();
        const refused = [...clip.contents.uses].find(id => !canPlace(id));
        if (refused !== undefined) {
          const { value: name } = getNames(engine).get(getTop(engine)!);
          throw new Error(
            refused === within
              ? `This is a copy of ${name}, which can’t have itself inside`
              : `${getBlueprint(refused).name} has ${name} inside, which can’t have itself inside`,
          );
        }
        // Copies can come from before their blueprint was last saved, and get up to date with it.
        await update(state.blueprints, new Map(), {
          edit: () => {
            const tops = pasteEntities(engine, clip, getTop(engine) ?? engine.RootEntity);
            unlinkOrphans(engine, tops, state.blueprints);
            operations.updateSelectedEntities(tops, 'replace');
          },
        });
      }),

    /** Gives the copy the blueprint's values back, for these overrides or for all of them. */
    reset: (top: Entity, reverted?: readonly Override[]) =>
      enqueue(async () => {
        const { copy, blueprint } = getIntactCopy(top);
        const overrides = reverted
          ? copy.link.overrides.filter(
              item => !reverted.some(override => isSameOverride(item, override)),
            )
          : [];
        writeCopies(engine, [{ top, blueprint, link: { ...copy.link, overrides } }]);
        await operations.dispatch();
      }),

    /** Makes the copy's own values the blueprint's, for one override or for all of them. */
    applyToBlueprint: (top: Entity, override?: Override) =>
      enqueue(async () => {
        const { copy, blueprint } = getIntactCopy(top);
        if (copy.link.revision !== blueprint.revision) {
          throw new Error('Update this copy before you change its blueprint');
        }
        const applied = override ? [override] : copy.link.overrides;
        const { engine: own, nextPart } = saveBlueprint(blueprint).blueprint;
        const entities = toEntityMap(copy.link);
        const read = readForBlueprint(engine, entities);
        const ownTokens = createTokens(
          own,
          new Map([...blueprint.parts.keys()].map(part => [part, part as Entity])),
        );
        const readOwn = ({ part, component, path }: Override): Json => {
          const entity = entities.get(part)!;
          if (component === NAME) return getNames(engine).get(entity).value;
          const values = readPart(engine, part, entity, createTokens(engine, entities));
          return getAt(values.get(component), [...path]);
        };
        /** What the blueprint got for each override. */
        const given: { override: Override; value: Json }[] = [];
        const changes = new Map<Entity, Set<string>>();
        for (const part of new Set(applied.map(item => item.part))) {
          const { values: before } = blueprint.parts.get(part)!;
          const clean = read(part);
          const values = new Map(before);
          for (const item of applied.filter(other => other.part === part)) {
            const { component } = item;
            const path = [...item.path];
            changes.set(part as Entity, (changes.get(part as Entity) ?? new Set()).add(component));
            if (component === NAME) {
              const { value } = getNames(engine).get(entities.get(part)!);
              getNames(own).createOrReplace(part as Entity, { value });
              given.push({ override: item, value });
              continue;
            }
            const value = getAt(clean.get(component), path);
            const next = setAt(values.get(component), path, value);
            if (next?.value === undefined) values.delete(component);
            else if (next) values.set(component, next.value);
            given.push({ override: item, value });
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
            skipped: synced.skipped,
            // The copy keeps what the blueprint didn't get: what it names outside of it, and what
            // the creator changed since.
            edit: () => {
              const link = getLinks(engine).getMutable(top);
              link.overrides = link.overrides.filter(item => {
                const found = given.find(({ override }) => isSameOverride(override, item));
                return !found || !isEqual(found.value, readOwn(item));
              });
            },
          },
        );
      }),

    /** Brings one copy up to date, and gives it back the parts it lost. */
    update: (top: Entity) =>
      enqueue(async () => {
        const { copy, blueprint } = getCopy(top);
        const Transform = getTransforms(engine);
        if (!Transform.has(top)) Transform.create(top);
        const version = getVersion(copy.link);
        if (version) putPartsBack(engine, copy, version);
        const own = new Set(toEntityMap(copy.link).values());
        const parent = (Transform.get(top).parent ?? engine.RootEntity) as Entity;
        // What was added to the copy is the creator's work, so it moves out and stays.
        const children = getChildren(engine);
        const added = new Set(getTree(children, top).filter(entity => !own.has(entity)));
        for (const entity of added) {
          const above = Transform.get(entity).parent as Entity;
          if (!added.has(above)) setParent(engine)(entity, parent);
        }
        if (version) recordDifferences(engine, copy, version);
        writeCopies(engine, [{ top, blueprint, link: getLinks(engine).get(top) }]);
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

/** "Gate copy", or "Gate copy 2" when there is one already. */
function getCopyName(name: string, taken: ReadonlySet<string>): string {
  const base = `${name.replace(/ copy( \d+)?$/, '')} copy`;
  for (let count = 1; ; count++) {
    const next = count === 1 ? base : `${base} ${count}`;
    if (!taken.has(next)) return next;
  }
}

/** Puts the parts under the entity they were under, where they are in the world. */
function putPartsBack(engine: IEngine, copy: Copy, version: Blueprint) {
  const EPSILON = 1e-4;
  const Transform = getTransforms(engine);
  for (const { part, entity, parent } of findMovedParts(engine, copy, version)) {
    setParent(engine)(entity, parent);
    // One that didn't move in the world is back where the blueprint has it, and not a change.
    const base = version.parts.get(part)!.values.get(CoreComponents.TRANSFORM) as object;
    const transform = Transform.getMutable(entity);
    for (const [key, vector] of Object.entries(base ?? {})) {
      const mine = transform[key as 'position'] as unknown as Record<string, number>;
      const isSame = Object.entries(vector as Record<string, number>).every(
        ([axis, value]) => Math.abs(mine[axis] - value) < EPSILON,
      );
      if (isSame) Object.assign(mine, vector);
    }
  }
}

/** Makes ordinary entities of the copies whose blueprint was deleted since they were copied. */
function unlinkOrphans(engine: IEngine, tops: readonly Entity[], blueprints: Blueprints) {
  const Links = getLinks(engine);
  const children = getChildren(engine);
  for (const top of tops.flatMap(entity => getTree(children, entity))) {
    const link = Links.getOrNull(top);
    if (!link || blueprints.has(link.blueprint)) continue;
    // Inside another copy it is as its blueprint has it.
    if (findCopy(engine, top)?.top === top) unlinkCopy(engine, { top, link });
  }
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
