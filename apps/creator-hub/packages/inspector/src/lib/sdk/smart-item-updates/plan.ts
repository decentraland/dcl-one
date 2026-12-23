import type {
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
  TransformType,
} from '@dcl/ecs';
import type { AssetComposite } from '@dcl/asset-packs';
import { ActionType, getNextId } from '@dcl/asset-packs';

import type { EditorComponents, SdkComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { mergeLayout, type ScriptLayout, type ScriptParamUnion } from '../script-params';
import { createEnumEntityId } from '../enum-entity';
import { addChild } from '../operations/add-child';
import type { ActionReference } from './action-refs';
import { collectActionReferences } from './action-refs';
import type { EntityValues, ItemEntities } from './composite';
import {
  cleanComposite,
  createTokens,
  matchEntities,
  placeInScratchEngine,
  readEntities,
  readValues,
} from './composite';
import { type PlacedItem, UNRECORDED_VERSION } from './find';
import { convertWiring, LEGACY_WIRING } from './legacy';
import { isEqual, mergeThreeWay } from './merge';

/** What the creator has to know about an update before taking it. */
export type UpdateNotice =
  /** Admin Tools moved its settings to a script. */
  | { kind: 'admin-tools'; entity: Entity }
  /** The new version of the item `name` needs the multiplayer server, which the scene has off. */
  | { kind: 'multiplayer-server'; name: string }
  /** `from` runs an action of `to` that the new version no longer has. */
  | { kind: 'lost-action'; from: Entity; to: Entity; action: string }
  /** The creator changed a setting of `entity` that the new version no longer has. */
  | { kind: 'lost-setting'; entity: Entity; setting: string };

/** The methods of each item's new scripts, by asset id and then by file. */
export type NewMethods = ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;

type NewChild = { id: number; parent: number; name: string };

export type ItemPlan = {
  item: PlacedItem;
  entities: ItemEntities;
  newChildren: NewChild[];
  /** Null takes the component away. */
  changes: { id: number; component: string; value: unknown }[];
  notices: UpdateNotice[];
};

type Script = { path: string; priority: number; layout?: ScriptLayout | string };
type Action = { name: string; type: string; jsonPayload: unknown };

// Entities that only the old version has take ids past any a composite uses.
const OLD_ONLY_ID = 1_000_000;

const fileName = (path: string) => path.split('/').pop();

const layoutOf = (script: Script | undefined): ScriptLayout | undefined =>
  typeof script?.layout === 'object' && script.layout?.params ? script.layout : undefined;

const listOf = <T>(values: EntityValues | null | undefined, name: string): T[] =>
  (values?.get(name) as { value: T[] } | undefined)?.value ?? [];

/** The new layout with the values of the old one that the creator changed. */
function mergeScriptLayout(
  base: ScriptLayout | undefined,
  mine: ScriptLayout | undefined,
  theirs: ScriptLayout | undefined,
): ScriptLayout | undefined {
  if (!theirs || !mine) return theirs;
  const params: Record<string, ScriptParamUnion> = {};
  for (const [name, param] of Object.entries(theirs.params)) {
    const own = mine.params[name];
    if (own?.type !== param.type) continue;
    const from = base?.params[name];
    const value = mergeThreeWay(
      from?.type === param.type ? from.value : undefined,
      own.value,
      param.value,
    );
    params[name] = { ...own, value } as ScriptParamUnion;
  }
  return mergeLayout(theirs, { ...mine, params });
}

/** The settings the creator changed that the new script, if there is one, has no place for. */
function findLostSettings(
  base: Script | undefined,
  mine: Script,
  theirs: Script | undefined,
): string[] {
  const [before, fresh] = [layoutOf(base)?.params, layoutOf(theirs)?.params];
  return Object.entries(layoutOf(mine)?.params ?? {}).flatMap(([name, { type, value }]) =>
    fresh?.[name]?.type === type || isEqual(value, before?.[name]?.value) ? [] : [name],
  );
}

function mergeScripts(
  base: EntityValues | null,
  mine: EntityValues,
  theirs: EntityValues,
  folder: string,
): { scripts: Script[]; lostSettings: string[] } {
  const [before, own, fresh] = [base, mine, theirs].map(values =>
    listOf<Script>(values, EditorComponentNames.Script),
  );
  const find = (scripts: Script[], path: string) =>
    scripts.find(script => fileName(script.path) === fileName(path));
  const replaced = new Set<Script>();
  const lostSettings: string[] = [];

  const merged = fresh.flatMap(script => {
    const from =
      find(before, script.path) ??
      // The only script of the item can have a new file name.
      (before.length === 1 && fresh.length === 1 ? before[0] : undefined);
    const current = find(own, from?.path ?? script.path);
    if (!current) return from ? [] : [script];
    replaced.add(current);
    lostSettings.push(...findLostSettings(from, current, script));
    return [
      {
        ...script,
        priority: mergeThreeWay(from?.priority, current.priority, script.priority) as number,
        layout: mergeScriptLayout(layoutOf(from), layoutOf(current), layoutOf(script)),
      },
    ];
  });
  // The scripts of the item that the new version dropped go; the ones the creator added stay.
  const [dropped, added] = [true, false].map(isInFolder =>
    own.filter(
      script => !replaced.has(script) && script.path.startsWith(`${folder}/`) === isInFolder,
    ),
  );
  for (const script of dropped) {
    lostSettings.push(...findLostSettings(find(before, script.path), script, undefined));
  }
  return { scripts: [...merged, ...added], lostSettings };
}

function withSettings(script: Script, settings: Record<string, unknown>): Script {
  const layout = layoutOf(script);
  if (!layout) return script;
  const params = Object.fromEntries(
    Object.entries(layout.params).map(([name, param]) => [
      name,
      name in settings ? ({ ...param, value: settings[name] } as ScriptParamUnion) : param,
    ]),
  );
  return { ...script, layout: mergeLayout(layout, { ...layout, params }) };
}

/** Whether the creator removed the part that made the old version of the item do something. */
function removedWiring(base: EntityValues | null, mine: EntityValues): boolean {
  const { Actions, Triggers } = EditorComponentNames;
  const main = [Triggers, Actions].find(name => base?.has(name));
  return !!main && !mine.has(main);
}

/** Whether an action the old version came with isn't as it was, or can't be told to be. */
function changedActions(base: EntityValues | null, mine: EntityValues): boolean {
  const own = listOf<Action>(mine, EditorComponentNames.Actions);
  if (!base) return own.length > 0;
  return listOf<Action>(base, EditorComponentNames.Actions).some(
    original =>
      !isEqual(
        original,
        own.find(({ name }) => name === original.name),
      ),
  );
}

type EntityContext = {
  id: number;
  entity: Entity;
  folder: string;
  assetId: string;
  references: ActionReference[];
  methods: ReadonlyMap<string, readonly string[]> | undefined;
  ownerOf: (id: number) => Entity | undefined;
};

/** The values one entity has after the update, and what the creator should know about it. */
function mergeEntity(
  base: EntityValues | null,
  mine: EntityValues,
  theirs: EntityValues,
  { id, entity, folder, assetId, references, methods, ownerOf }: EntityContext,
): { values: EntityValues; notices: UpdateNotice[] } {
  const { Actions, AdminTools, Config, Script, Triggers } = EditorComponentNames;
  const values: EntityValues = new Map();
  const notices: UpdateNotice[] = [];

  for (const name of new Set([...theirs.keys(), ...mine.keys()])) {
    const own = mine.get(name);
    const fresh = theirs.get(name);
    let value = mergeThreeWay(base?.get(name), own, fresh);
    // The model is the item's, so it goes when the new version shows another way.
    const isModel =
      name === CoreComponents.GLTF_CONTAINER || name === EditorComponentNames.Placeholder;
    if (
      isModel &&
      fresh === undefined &&
      `${(own as { src?: string })?.src}`.startsWith(`${folder}/`)
    ) {
      value = undefined;
    }
    if (value !== undefined) values.set(name, value);
  }

  const ownSync = mine.get(CoreComponents.SYNC_COMPONENTS) as { components: string[] } | undefined;
  if (ownSync && !theirs.has(CoreComponents.SYNC_COMPONENTS)) {
    const before = base?.get(CoreComponents.SYNC_COMPONENTS) as typeof ownSync;
    // An action the creator gave the item, such as one that hides a wall, changes it in play, and
    // without the sync only the player who runs it would see that. Without the old version there is
    // no telling what the creator gave it, so the sync stays.
    const isInUse =
      !base ||
      ownSync.components.some(name => !before?.components.includes(name)) ||
      listOf<Action>(mine, Actions).some(
        ({ name }) => !listOf<Action>(base, Actions).some(action => action.name === name),
      );
    if (isInUse) values.set(CoreComponents.SYNC_COMPONENTS, ownSync);
    else values.delete(CoreComponents.SYNC_COMPONENTS);
  }

  if (theirs.has(Config) ? mine.has(Config) || !base?.has(Config) : false) {
    const own = mine.get(Config) as { isBasicViewEnabled?: boolean } | undefined;
    const fresh = theirs.get(Config) as { isBasicViewEnabled: boolean };
    const isBasicViewEnabled = own?.isBasicViewEnabled ?? fresh.isBasicViewEnabled;
    values.set(Config, { ...fresh, isBasicViewEnabled, assetId });
  } else if (!base || base.has(Config)) {
    values.delete(Config);
  }

  const { scripts, lostSettings } = mergeScripts(base, mine, theirs, folder);
  const inFolder = (script: Script) => script.path.startsWith(`${folder}/`);
  const isNewScript =
    scripts.some(inFolder) &&
    ![...listOf<Script>(base, Script), ...listOf<Script>(mine, Script)].some(inFolder);
  const keepWiring = () => {
    for (const name of [...LEGACY_WIRING, Script]) {
      if (mine.has(name)) values.set(name, mine.get(name));
      else values.delete(name);
    }
  };
  let converted = false;

  if (isNewScript && removedWiring(base, mine)) {
    // The creator took what the item does out of it, so the script that does it now stays out.
    keepWiring();
    return { values, notices };
  }
  if (isNewScript && mine.has(AdminTools)) {
    const settings = mine.get(AdminTools) as Record<string, unknown>;
    scripts[0] = withSettings(scripts[0], settings);
    values.delete(AdminTools);
    values.delete(CoreComponents.VISIBILITY_COMPONENT);
    notices.push({ kind: 'admin-tools', entity });
  } else if (isNewScript && (mine.has(Triggers) || mine.has(CoreComponents.POINTER_EVENTS))) {
    const layout = layoutOf(scripts[0]);
    const settings =
      layout && convertWiring(base, mine, layout, folder, `{${id}:${Actions}}`, ownerOf);
    if (!settings) {
      keepWiring();
      return { values, notices };
    }
    scripts[0] = withSettings(scripts[0], settings);
    values.delete(Triggers);
    values.delete(CoreComponents.POINTER_EVENTS);
    converted = true;
  } else if (isNewScript && changedActions(base, mine)) {
    keepWiring();
    return { values, notices };
  }
  if (scripts.length) values.set(Script, { value: scripts });
  else values.delete(Script);
  for (const setting of lostSettings) notices.push({ kind: 'lost-setting', entity, setting });

  const stillWorks = ({ type, jsonPayload }: Action) => {
    if (type !== ActionType.CALL_SCRIPT_METHOD) return true;
    const { scriptPath, methodName } = jsonPayload as { scriptPath: string; methodName: string };
    if (!scriptPath?.startsWith(`${folder}/`)) return true;
    const script = scripts.find(({ path }) => path === scriptPath);
    if (!script) return false;
    return (
      !!layoutOf(script)?.actions?.some(action => action.methodName === methodName) ||
      !!methods?.get(scriptPath.slice(folder.length + 1))?.includes(methodName)
    );
  };
  const ownActions = listOf<Action>(mine, Actions);
  const merged = (
    mergeThreeWay(
      { value: listOf(base, Actions) },
      { value: ownActions },
      { value: listOf(theirs, Actions) },
    ) as {
      value: Action[];
    }
  ).value.filter(stillWorks);
  for (const { from, action: name } of references) {
    if (converted && from === entity) continue;
    if (merged.some(action => action.name === name)) continue;
    const action = ownActions.find(own => own.name === name);
    if (!action) continue; // it already pointed at nothing
    if (stillWorks(action)) merged.push(action);
    else notices.push({ kind: 'lost-action', from, to: entity, action: name });
  }
  // An action that runs others of the same item, such as a batch, needs them to be there.
  for (const { jsonPayload } of merged) {
    const { actions: names } = (jsonPayload ?? {}) as { actions?: unknown };
    for (const name of Array.isArray(names) ? names : []) {
      if (merged.some(action => action.name === name)) continue;
      const action = ownActions.find(own => own.name === name);
      if (action && stillWorks(action)) merged.push(action);
    }
  }
  const keepsEmpty = theirs.has(Actions) || (mine.has(Actions) && !!base && !base.has(Actions));
  if (merged.length || keepsEmpty) values.set(Actions, { id: `{${id}:${Actions}}`, value: merged });
  else values.delete(Actions);

  return { values, notices };
}

/** The ids that the entities of the old composite have in the new one. */
function alignIds(
  previous: AssetComposite,
  current: AssetComposite,
  next: { engine: IEngine; entities: ItemEntities },
  nextRoot: Entity,
): (id: number) => number {
  const nextIds = new Map([...next.entities].map(([id, entity]) => [entity, id]));
  const shared = matchEntities(next.engine, previous, nextRoot);
  const nameOf = (composite: AssetComposite) =>
    new Map(readEntities(composite).map(({ id, name }) => [id, name ?? '']));
  const [before, after] = [nameOf(previous), nameOf(current)];
  return id =>
    after.has(id) && after.get(id) === before.get(id)
      ? id
      : (nextIds.get(shared.get(id) as Entity) ?? OLD_ONLY_ID + id);
}

const mapKeys = (entities: ItemEntities, map: (id: number) => number): ItemEntities =>
  new Map([...entities].map(([id, entity]) => [map(id), entity]));

function planItem(
  engine: IEngine,
  item: PlacedItem,
  references: ActionReference[],
  newMethods: NewMethods,
): ItemPlan {
  const { asset, folder, root, placedFrom } = item;
  const composite = cleanComposite(asset.composite);
  const [rootEntry, ...childEntries] = readEntities(composite);
  const next = placeInScratchEngine(composite, folder);
  const toNextId = placedFrom
    ? alignIds(placedFrom, composite, next, next.entities.get(rootEntry.id)!)
    : (id: number) => id;

  const entities = mapKeys(matchEntities(engine, placedFrom ?? composite, root), toNextId);
  const previous = placedFrom && placeInScratchEngine(placedFrom, folder);
  const previousEntities = previous && mapKeys(previous.entities, toNextId);

  const Actions = engine.getComponent(EditorComponentNames.Actions) as EditorComponents['Actions'];
  const owners = new Map([...engine.getEntitiesWith(Actions)].map(([to, { id }]) => [id, to]));
  const tokens = createTokens(engine, entities);
  const nextTokens = createTokens(next.engine, next.entities);
  const previousTokens =
    previous && previousEntities && createTokens(previous.engine, previousEntities);
  // Where the item stands is the creator's; where its parts stand in it can come from the item.
  const readItem = (from: IEngine, entity: Entity, read: typeof tokens, id: number) => {
    const values = readValues(from, entity, read);
    const place = values.get(CoreComponents.TRANSFORM) as Record<string, unknown> | undefined;
    values.delete(CoreComponents.TRANSFORM);
    if (place && id !== rootEntry.id) {
      const { parent: _parent, ...local } = place;
      values.set(CoreComponents.TRANSFORM, local);
    }
    return values;
  };

  const plan: ItemPlan = { item, entities, newChildren: [], changes: [], notices: [] };
  for (const [id, entity] of entities) {
    const fresh = next.entities.get(id);
    if (fresh === undefined) continue; // a part that the new version no longer has is left alone
    const before = previousEntities?.get(id);
    const mine = readItem(engine, entity, tokens, id);
    const base =
      before === undefined ? null : readItem(previous!.engine, before, previousTokens!, id);
    const { values, notices } = mergeEntity(
      base,
      mine,
      readItem(next.engine, fresh, nextTokens, id),
      {
        id,
        entity,
        folder,
        assetId: asset.id,
        references: references.filter(({ to }) => to === entity),
        methods: newMethods.get(asset.id),
        ownerOf: own => owners.get(own),
      },
    );
    plan.notices.push(...notices);
    for (const component of new Set([...mine.keys(), ...values.keys()])) {
      const value = values.get(component);
      if (isEqual(value, mine.get(component))) continue;
      plan.changes.push({ id, component, value: value ?? null });
    }
  }

  // A part missing from the scene is new only when the old version didn't have it either.
  for (const { id, parent, name } of placedFrom ? childEntries : []) {
    if (entities.has(id) || previousEntities?.has(id)) continue;
    plan.newChildren.push({ id, parent: parent!, name: name ?? `${asset.name}_${id}` });
    for (const [component, value] of readItem(
      next.engine,
      next.entities.get(id)!,
      nextTokens,
      id,
    )) {
      plan.changes.push({ id, component, value });
    }
  }
  return plan;
}

/** Works out every change of an update. Nothing is written. */
export function planUpdate(
  engine: IEngine,
  items: readonly PlacedItem[],
  newMethods: NewMethods = new Map(),
): ItemPlan[] {
  const references = collectActionReferences(engine);
  return items.map(item => planItem(engine, item, references, newMethods));
}

/**
 * Writes the planned changes to the scene, for the caller to dispatch as one step. Returns what
 * takes them back, which it does itself when one of them fails.
 */
export function applyUpdate(engine: IEngine, plans: readonly ItemPlan[]): () => void {
  const reverts: (() => void)[] = [];
  const revert = () => {
    for (const step of reverts.splice(0).reverse()) step();
  };
  try {
    writeUpdate(engine, plans, reverts);
  } catch (error) {
    revert();
    throw error;
  }
  return revert;
}

function writeUpdate(engine: IEngine, plans: readonly ItemPlan[], reverts: (() => void)[]): void {
  const Transform = engine.getComponent(CoreComponents.TRANSFORM) as SdkComponents['Transform'];
  const NetworkEntity = engine.getComponent(
    CoreComponents.NETWORK_ENTITY,
  ) as SdkComponents['NetworkEntity'];
  const SmartItem = engine.getComponent(
    EditorComponentNames.SmartItem,
  ) as EditorComponents['SmartItem'];
  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  const enumEntity = createEnumEntityId(engine);
  const remember = (component: { componentName: string }, entity: Entity) => {
    const definition = engine.getComponent(component.componentName) as SdkComponents['Transform'];
    const value = structuredClone(definition.getOrNull(entity));
    reverts.push(() => {
      if (value) definition.createOrReplace(entity, value as TransformType);
      else definition.deleteFrom(entity);
    });
  };

  for (const { item, entities, newChildren, changes } of plans) {
    for (const { id, parent, name } of newChildren) {
      const parentEntity = entities.get(parent);
      if (parentEntity === undefined) continue;
      remember(Nodes, engine.RootEntity);
      const child = addChild(engine)(parentEntity, name);
      reverts.push(() => engine.removeEntity(child));
      entities.set(id, child);
    }
    const tokens = createTokens(engine, entities, () => getNextId(engine));
    for (const { id, component: name, value } of changes) {
      const entity = entities.get(id);
      if (entity === undefined) continue;
      const component = engine.getComponent(
        name,
      ) as LastWriteWinElementSetComponentDefinition<unknown>;
      remember(component, entity);
      if (name === CoreComponents.SYNC_COMPONENTS) remember(NetworkEntity, entity);
      if (value === null) {
        component.deleteFrom(entity);
        if (name === CoreComponents.SYNC_COMPONENTS) NetworkEntity.deleteFrom(entity);
      } else if (name === CoreComponents.TRANSFORM) {
        Object.assign(Transform.getMutable(entity), value);
      } else {
        component.createOrReplace(entity, tokens.write(name, value));
        if (name === CoreComponents.SYNC_COMPONENTS && !NetworkEntity.has(entity)) {
          NetworkEntity.create(entity, {
            entityId: enumEntity.getNextEnumEntityId(),
            networkId: 0,
          });
        }
      }
    }
    remember(SmartItem, item.root);
    SmartItem.createOrReplace(item.root, {
      assetId: item.asset.id,
      version: item.asset.version ?? UNRECORDED_VERSION,
    });
  }
}
