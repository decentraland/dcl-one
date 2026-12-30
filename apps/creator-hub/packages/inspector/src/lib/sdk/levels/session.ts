import type { Entity, IEngine, Vector3Type } from '@dcl/ecs';

import { t } from '../../i18n';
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
import type { Level } from './level';
import { copyLevel, readLevel, saveLevel } from './level';
import type { Clip } from './clipboard';
import { pasteEntities } from './clipboard';
import type { Copy } from './copies';
import { findCopies, findCopy, findMovedParts, isIntact } from './copies';
import { buildLevel, findCreateProblem, linkSelection, readForLevel, selectParts } from './create';
import { getNewLevelPath, isLevelPath, LEVELS_DIR } from './format';
import type { GetLevel, Override } from './overrides';
import { getChanges, isSameOverride, recordChanges, recordDifferences } from './overrides';
import { getChildren, getLinks, getTransforms, getTree, toEntityMap } from './links';
import { getNames, NAME, readPart } from './parts';
import { getAt, setAt } from './paths';
import type { Incoming, SceneLevels } from './library/incoming';
import { readInputs, refreshInputs } from './scripts';
import type { Levels } from './sync';
import { guardParts } from './switch';
import { applySync, contains, findLoops, planSync, syncLevels } from './sync';
import { addSceneTags, hasNewTags } from './tags';
import { createNamer, writeCopies, writeValues } from './write-copies';

type Sdk = Pick<SdkContextValue, 'engine' | 'operations'>;
type DataLayer = Pick<
  DataLayerRpcClient,
  'getFilesList' | 'getFilesSizes' | 'importAsset' | 'removeAsset' | 'removeAssets'
>;

export type LevelsState = {
  isLoaded: boolean;
  levels: Levels;
  /** The files that can't be used, with the reason. */
  problems: { path: string; message: string }[];
  /** The levels that contain themselves, whose insides are left as they are. */
  loops: ReadonlySet<string>;
  /** The levels with copies that would get too many parts at once, and stay as they are. */
  skipped: ReadonlySet<string>;
};

/** `missing`: its level is gone. `changed`: another editor added, deleted or moved parts. */
export type CopyStatus = 'ok' | 'outdated' | 'changed' | 'missing';

export const EMPTY_STATE: LevelsState = {
  isLoaded: false,
  levels: new Map(),
  problems: [],
  loops: new Set(),
  skipped: new Set(),
};

export type LevelSession = ReturnType<typeof createLevelSession>;

/**
 * The levels of the open scene, and every edit of them and of their copies. `within`: the
 * engine holds the level with that id, which can't get a copy of itself.
 */
export function createLevelSession(
  { engine, operations }: Sdk,
  dataLayer: DataLayer,
  { within }: { within?: string } = {},
) {
  let state = EMPTY_STATE;
  const listeners = new Set<() => void>();
  const setState = (next: Partial<LevelsState>) => {
    state = { ...state, ...next };
    if (next.levels) state.loops = findLoops(next.levels);
    for (const listener of [...listeners]) listener();
  };

  // A copy can be behind its level, and what the creator changed on it is seen against the
  // version it was made from.
  const versions = new Map<string, Level>();
  const remember = (levels: Iterable<Level>) => {
    for (const level of levels) {
      versions.set(`${level.id}:${level.revision}`, level);
    }
  };
  const getVersion: GetLevel = ({ level, revision }) => versions.get(`${level}:${revision}`);

  // Edits wait for each other: each reads what the one before it wrote.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  type Contents = ReadonlyMap<string, string | null>;
  /** The text of each level's file, or null when it couldn't be read. */
  let contents: Contents = new Map();
  /** Those with such copies inside other levels. */
  let skippedInside: ReadonlySet<string> = new Set();

  type Read = Pick<LevelsState, 'levels' | 'problems'> & { contents: Contents };

  /** Reads the files again. Returns what is in them, or null when no file changed. */
  const readFiles = async (): Promise<Read | null> => {
    const { files: listed } = await dataLayer.getFilesSizes({ path: LEVELS_DIR, ignore: [] });
    const paths = listed.map(({ path }) => path).filter(isLevelPath);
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

    const before = new Map([...state.levels.values()].map(item => [item.path, item]));
    const levels = new Map<string, Level>();
    const problems: LevelsState['problems'] = [];
    for (const [path, text] of next) {
      try {
        if (text === null) throw new Error(t('the file can’t be read'));
        const known = contents.get(path) === text ? before.get(path) : undefined;
        const level = known ?? readLevel(path, new TextEncoder().encode(text));
        const other = levels.get(level.id);
        if (other) throw new Error(t('"{path}" has the same id', { path: other.path }));
        levels.set(level.id, level);
      } catch (error) {
        console.error(`Failed to read the level "${path}":`, error);
        problems.push({ path, message: error instanceof Error ? error.message : `${error}` });
      }
    }
    remember(levels.values());
    return { levels, problems, contents: next };
  };

  /**
   * Writes `files` and then brings the scene up to `levels`, as one undo step. Nothing changes
   * when the files can't be written.
   */
  const update = async (
    levels: Levels,
    files: Map<string, Uint8Array>,
    {
      edit,
      read,
      skipped = skippedInside,
    }: { edit?: () => void; read?: Read; skipped?: ReadonlySet<string> } = {},
  ) => {
    const isOpening = !state.isLoaded;
    if (files.size) {
      const editFollows = !!edit || planSync(engine, levels, getVersion).outdated.length > 0;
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
    remember(levels.values());
    setState({ levels, problems: read?.problems ?? state.problems, isLoaded: true });
    edit?.();
    const plan = planSync(engine, levels, getVersion);
    skippedInside = skipped;
    if (skipped.size || plan.skipped.size || state.skipped.size) {
      setState({ skipped: new Set([...skipped, ...plan.skipped]) });
    }
    const { hasChanged, lostOverrides } = applySync(engine, plan, getVersion, { isOpening });
    if (lostOverrides) {
      console.warn(`${lostOverrides} changes of copies of levels no longer have a place`);
    }
    if (edit || hasChanged) await operations.dispatch();
  };

  const load = async ({ isHistory = false, areInputsNew = false } = {}) => {
    const isFirst = !state.isLoaded;
    const read = await readFiles();
    if (!read && !areInputsNew) return;
    const { levels } = read ?? state;
    if (isHistory && !isFirst) {
      if (!read) return;
      contents = read.contents;
      setState({ levels, problems: read.problems, isLoaded: true });
      return;
    }
    const inputs =
      isFirst || areInputsNew
        ? await readInputs(
            dataLayer,
            [...levels.values()].map(({ engine }) => engine),
          )
        : new Map();
    const synced = syncLevels(levels, getVersion, own => refreshInputs(own, inputs));
    const { skipped } = synced;
    await update(synced.levels, synced.files, { read: read ?? undefined, skipped });
  };

  const getCopy = (top: Entity): { copy: Copy; level: Level } => {
    const link = getLinks(engine).getOrNull(top);
    const level = link && state.levels.get(link.level);
    if (!link || !level) throw new Error(t('The level of this copy is not in the scene'));
    return { copy: { top, link }, level };
  };

  /** The copy and its level, whose values can only be told apart part by part. */
  const getIntactCopy = (top: Entity) => {
    const found = getCopy(top);
    if (isIntact(engine, found.copy, getVersion(found.copy.link))) return found;
    throw new Error(t('Repair this copy first: it has other parts than its level'));
  };

  const getLevel = (id: string): Level => {
    const level = state.levels.get(id);
    if (!level) throw new Error(t('This level is not in the scene'));
    return level;
  };

  /** Throws when `parent` can't get anything. */
  const checkParent = (parent: Entity) => {
    if (findCopy(engine, parent)) throw new Error(t('Nothing can be added inside a copy'));
  };

  const place = (id: string, position: Vector3Type, parent: Entity = engine.RootEntity): Entity => {
    const level = getLevel(id);
    if (!canPlace(id)) throw new Error(t('A level can’t have a copy of itself inside'));
    checkParent(parent);
    const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
    const top = engine.addEntity();
    getTransforms(engine).create(top, { parent, position });
    getNames(engine).create(top, { value: createNamer(engine)(level.name) });
    Nodes.createOrReplace(engine.RootEntity, { value: pushChild(engine, parent, top) });
    writeCopies(engine, [{ top, level, link: null }]);
    operations.updateSelectedEntity(top);
    return top;
  };

  /** Brings levels from outside into the scene with their files, and does `edit`. */
  const bring = async (prepare: (scene: SceneLevels) => Promise<Incoming>, edit?: () => void) => {
    // Which paths are taken is only known once the files were read.
    if (!state.isLoaded) await load();
    const { levels: before } = state;
    const incoming = await prepare({ levels: before, taken: [...contents.keys()] });
    const { move, versions: made } = incoming;
    remember([...made, ...move.versions.values()]);
    const { levels, skipped } = syncLevels(
      new Map([...move.levels, ...incoming.levels.map(level => [level.id, level] as const)]),
      getVersion,
    );
    const changed = [...levels.values()].filter(level => before.get(level.id) !== level);
    // The levels come last: one is only there when all it needs is.
    const files = new Map([
      ...incoming.pickFiles(changed),
      ...changed.map(level => [level.path, saveLevel(level).content] as const),
    ]);
    const moved = new Set([...move.versions.values()].map(({ id }) => id));
    // Without a change of the scene, the files are an undo step of their own, which must not wait
    // for one. The copies that get up to date are counted by `update`.
    const changesScene =
      !!edit ||
      hasNewTags(engine, incoming.levels) ||
      findCopies(engine).some(({ link }) => moved.has(link.level));
    const editScene = () => {
      move.applyTo(engine);
      edit?.();
      addSceneTags(engine, incoming.levels);
    };
    await update(levels, files, { skipped, edit: changesScene ? editScene : undefined });
  };

  const canPlace = (id: string) =>
    within === undefined || (id !== within && !contains(state.levels, id, within));

  let close!: () => void;
  const closed = new Promise<void>(resolve => (close = resolve));
  const letGo = guardParts(engine);
  const stopRecording = onBeforeDispatch(engine, () => {
    if (!recordChanges(engine, getChanges(engine), getVersion)) return;
    enqueue(() => load({ areInputsNew: true })).catch(error =>
      console.error('Failed to give the levels the new inputs of a script:', error),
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
      const level = state.levels.get(link.level);
      if (!level) return 'missing';
      if (!isIntact(engine, { top, link }, getVersion(link))) return 'changed';
      return level.revision === link.revision ? 'ok' : 'outdated';
    },

    /** The level that `create` would make of the entities. Nothing changes yet. */
    draft: (chosen: readonly Entity[], name: string): Level =>
      buildLevel(engine, selectParts(engine, chosen), {
        id: crypto.randomUUID(),
        name,
        path: '',
      }).level,

    /** Makes a level of the entities, which become its first copy. Returns that copy. */
    create: (chosen: readonly Entity[], name: string) =>
      enqueue(async () => {
        const problem = findCreateProblem(engine, chosen);
        if (problem) throw new Error(problem);
        // Which names are taken is only known once the files were read.
        if (!state.isLoaded) await load();
        const path = getNewLevelPath(name, [...contents.keys()]);
        const selection = selectParts(engine, chosen);
        const { level, content } = buildLevel(engine, selection, {
          id: crypto.randomUUID(),
          name,
          path,
        });
        let top!: Entity;
        await update(new Map([...state.levels, [level.id, level]]), new Map([[path, content]]), {
          edit: () => {
            top = linkSelection(engine, selection, level);
            operations.updateSelectedEntity(top);
          },
        });
        return top;
      }),

    canPlace,

    /** Writes a level that was edited, and brings its copies up to date. */
    save: (level: Level) =>
      enqueue(async () => {
        const { level: saved, content } = saveLevel(level);
        remember([saved]);
        const synced = syncLevels(new Map([...state.levels, [saved.id, saved]]), getVersion);
        const files = new Map([[saved.path, content], ...synced.files]);
        await update(synced.levels, files, { skipped: synced.skipped });
      }),

    /**
     * Gives the level another name, and leaves the names of its copies as they are. `edit`: what
     * else changes in the engine, in the same undo step.
     */
    rename: (id: string, name: string, edit?: () => void) =>
      enqueue(async () => {
        const { level, content } = copyLevel(getLevel(id), { name });
        await update(new Map([...state.levels, [id, level]]), new Map([[level.path, content]]), {
          edit,
        });
      }),

    /** Makes another level with the same contents. Returns its id. */
    duplicate: (id: string) =>
      enqueue(async () => {
        const original = getLevel(id);
        const names = new Set([...state.levels.values()].map(({ name }) => name));
        const name = getCopyName(original.name, names);
        const { level, content } = copyLevel(original, {
          id: crypto.randomUUID(),
          name,
          path: getNewLevelPath(name, [...contents.keys()]),
        });
        await update(
          new Map([...state.levels, [level.id, level]]),
          new Map([[level.path, content]]),
        );
        return level.id;
      }),

    /** Deletes the level. Its copies stay, as ordinary entities. Returns those. */
    remove: (id: string) =>
      enqueue(async () => {
        const { name, path } = getLevel(id);
        const user = [...state.levels.values()].find(({ uses }) => uses.has(id));
        if (user)
          throw new Error(
            t('{name} is used inside {user}. Take it out of there first', {
              name,
              user: user.name,
            }),
          );
        const copies = findCopies(engine).filter(({ link }) => link.level === id);
        const { error } = await removeAssetFiles(dataLayer, [path], {
          editFollows: copies.length > 0,
        });
        if (error) throw new Error(t('{name} was not deleted', { name }), { cause: error });
        contents = new Map([...contents].filter(([other]) => other !== path));
        setState({
          levels: new Map([...state.levels].filter(([other]) => other !== id)),
        });
        for (const copy of copies) unlinkCopy(engine, copy);
        if (copies.length) await operations.dispatch();
        return copies.map(({ top }) => top);
      }),

    /** Places a copy. The caller dispatches. */
    place,

    /**
     * Adds a level from outside the scene and places a copy of it, as one undo step. When the scene
     * has that level, it is a copy of the scene's. Returns the copy.
     */
    placeIncoming: (
      id: string,
      prepare: (scene: SceneLevels) => Promise<Incoming>,
      position: Vector3Type,
      parent: Entity = engine.RootEntity,
    ) =>
      enqueue(async () => {
        checkParent(parent);
        let top!: Entity;
        const edit = () => void (top = place(id, position, parent));
        if (!state.isLoaded) await load();
        if (state.levels.has(id)) {
          const editWithTags = () => {
            edit();
            addSceneTags(engine, [getLevel(id)]);
          };
          await update(state.levels, new Map(), { edit: editWithTags });
        } else await bring(prepare, edit);
        return top;
      }),

    /** Gives levels of the scene, and all their copies, the version from outside. */
    replace: (prepare: (scene: SceneLevels) => Promise<Incoming>) => enqueue(() => bring(prepare)),

    /** Adds what was copied, also from another tab, as one undo step. */
    paste: (clip: Clip) =>
      enqueue(async () => {
        if (!state.isLoaded) await load();
        const refused = [...clip.contents.uses].find(id => !canPlace(id));
        if (refused !== undefined) {
          const { value: name } = getNames(engine).get(getTop(engine)!);
          throw new Error(
            refused === within
              ? t('This is a copy of {name}, which can’t have itself inside', { name })
              : t('{level} has {name} inside, which can’t have itself inside', {
                  level: getLevel(refused).name,
                  name,
                }),
          );
        }
        // Copies can come from before their level was last saved, and get up to date with it.
        await update(state.levels, new Map(), {
          edit: () => {
            const tops = pasteEntities(engine, clip, getTop(engine) ?? engine.RootEntity);
            unlinkOrphans(engine, tops, state.levels);
            operations.updateSelectedEntities(tops, 'replace');
          },
        });
      }),

    /** Gives the copy the level's values back, for these overrides or for all of them. */
    reset: (top: Entity, reverted?: readonly Override[]) =>
      enqueue(async () => {
        const { copy, level } = getIntactCopy(top);
        const overrides = reverted
          ? copy.link.overrides.filter(
              item => !reverted.some(override => isSameOverride(item, override)),
            )
          : [];
        writeCopies(engine, [{ top, level, link: { ...copy.link, overrides } }]);
        await operations.dispatch();
      }),

    /** Makes the copy's own values the level's, for one override or for all of them. */
    applyToLevel: (top: Entity, override?: Override) =>
      enqueue(async () => {
        const { copy, level } = getIntactCopy(top);
        if (copy.link.revision !== level.revision) {
          throw new Error(t('Update this copy before you change its level'));
        }
        const applied = override ? [override] : copy.link.overrides;
        const { engine: own } = saveLevel(level).level;
        const entities = toEntityMap(copy.link);
        const read = readForLevel(engine, entities);
        const ownTokens = createTokens(
          own,
          new Map([...level.parts.keys()].map(part => [part, part as Entity])),
        );
        const readOwn = ({ part, component, path }: Override): Json => {
          const entity = entities.get(part)!;
          if (component === NAME) return getNames(engine).get(entity).value;
          const values = readPart(engine, part, entity, createTokens(engine, entities));
          return getAt(values.get(component), [...path]);
        };
        /** What the level got for each override. */
        const given: { override: Override; value: Json }[] = [];
        const changes = new Map<Entity, Set<string>>();
        for (const part of new Set(applied.map(item => item.part))) {
          const { values: before } = level.parts.get(part)!;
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
        const saved = saveLevel({ ...level, engine: own });
        remember([saved.level]);
        const synced = syncLevels(new Map([...state.levels, [level.id, saved.level]]), getVersion);
        await update(synced.levels, new Map([[level.path, saved.content], ...synced.files]), {
          skipped: synced.skipped,
          // The copy keeps what the level didn't get: what it names outside of it, and what
          // the creator changed since.
          edit: () => {
            const link = getLinks(engine).getMutable(top);
            link.overrides = link.overrides.filter(item => {
              const found = given.find(({ override }) => isSameOverride(override, item));
              return !found || !isEqual(found.value, readOwn(item));
            });
          },
        });
      }),

    /** Brings one copy up to date, and gives it back the parts it lost. */
    update: (top: Entity) =>
      enqueue(async () => {
        const { copy, level } = getCopy(top);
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
        writeCopies(engine, [{ top, level, link: getLinks(engine).get(top) }]);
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
function putPartsBack(engine: IEngine, copy: Copy, version: Level) {
  const EPSILON = 1e-4;
  const Transform = getTransforms(engine);
  for (const { part, entity, parent } of findMovedParts(engine, copy, version)) {
    setParent(engine)(entity, parent);
    // One that didn't move in the world is back where the level has it, and not a change.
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

/** Makes ordinary entities of the copies whose level was deleted since they were copied. */
function unlinkOrphans(engine: IEngine, tops: readonly Entity[], levels: Levels) {
  const Links = getLinks(engine);
  const children = getChildren(engine);
  for (const top of tops.flatMap(entity => getTree(children, entity))) {
    const link = Links.getOrNull(top);
    if (!link || levels.has(link.level)) continue;
    // Inside another copy it is as its level has it.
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
