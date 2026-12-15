import type { Entity, IEngine } from '@dcl/ecs';
import type { AssetComposite } from '@dcl/asset-packs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import type { Asset, AssetPack } from '../../logic/catalog';
import { getAssetFolderName } from '../../logic/catalog';
import { EditorComponentNames } from '../components';
import { createEnumEntityId } from '../enum-entity';
import { addAsset } from '../operations/add-asset';
import { ROOT } from '../tree';
import { findOutdatedItems } from './find';
import { applyUpdate, planUpdate } from './plan';

const { Actions, Config, Script, Triggers, AdminTools } = EditorComponentNames;

type Values = Record<string, Record<string, unknown>>;

/** A composite from its components' values by entity. */
export const composite = (version: number, components: Values): AssetComposite => ({
  version,
  components: Object.entries(components).map(([name, data]) => ({
    name,
    data: Object.fromEntries(Object.entries(data).map(([id, json]) => [id, { json }])),
  })),
});

export const createAsset = (name: string, current: AssetComposite): Asset =>
  ({
    id: `id-of-${getAssetFolderName({ name })}`,
    name,
    category: 'test',
    tags: [],
    version: current.version,
    composite: current,
    contents: { 'composite.json': 'hash-composite', 'model.glb': 'hash-model' },
  }) as unknown as Asset;

export const script = (file: string, params: Record<string, unknown>, actions: string[] = []) => ({
  value: [
    {
      path: `{assetPath}/${file}`,
      priority: 0,
      layout: JSON.stringify({
        params,
        actions: actions.map(methodName => ({ methodName, params: {} })),
      }),
    },
  ],
});

const model = { src: '{assetPath}/model.glb' };
const sync = { value: ['asset-packs::Actions'] };
const clickTrigger = {
  value: [
    {
      type: 'on_input_action',
      conditions: [],
      basicViewId: 'trigger-when-clicked',
      actions: [
        { id: '{self:asset-packs::Actions}', name: 'Play Animation' },
        { id: '{self:asset-packs::Actions}', name: 'Play Sound' },
      ],
    },
  ],
};

/** A button as it was when triggers and actions made it work, and as a script makes it work. */
export const OLD_BUTTON = composite(1, {
  'core::GltfContainer': { 0: model },
  'core::PointerEvents': {
    0: {
      pointerEvents: [
        {
          eventType: 1,
          eventInfo: { button: 1, hoverText: 'Press', maxDistance: 10, showFeedback: true },
        },
      ],
    },
  },
  [Actions]: {
    0: {
      id: '{self}',
      value: [
        { name: 'Play Animation', type: 'play_animation', jsonPayload: '{"animation":"push"}' },
        {
          name: 'Play Sound',
          type: 'play_sound',
          jsonPayload: '{"src":"{assetPath}/click.mp3"}',
        },
      ],
    },
  },
  [Triggers]: { 0: clickTrigger },
  'core-schema::Sync-Components': { 0: sync },
});
export const NEW_BUTTON = createAsset(
  'Big Button',
  composite(2, {
    'core::GltfContainer': { 0: model },
    [Script]: {
      0: script('Button.ts', {
        hoverText: { type: 'string', value: 'Press' },
        onClick: { type: 'action', value: { entity: 0, action: '' } },
        inputButton: { type: 'number', value: 1 },
        sound: { type: 'string', value: 'click.mp3' },
        animation: { type: 'string', value: 'push' },
      }),
    },
  }),
);

/** A sign with a text of its own on a child, which only lost its sync. */
export const OLD_SIGN = composite(1, {
  'core::Transform': {
    513: { parent: 0, position: { x: 0, y: 1, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
  },
  'core::GltfContainer': { 0: model },
  'core::TextShape': { 513: { text: 'Hello', fontSize: 2 } },
  'core-schema::Name': { 0: { value: 'Sign' }, 513: { value: 'Text' } },
  'core-schema::Sync-Components': { 513: { value: ['core::TextShape'] } },
});
export const NEW_SIGN = createAsset(
  'Road Sign',
  composite(2, {
    'core::Transform': {
      513: { parent: 0, position: { x: 0, y: 1, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
    },
    'core::GltfContainer': { 0: model },
    'core::TextShape': { 513: { text: 'Hello', fontSize: 3 } },
    'core-schema::Name': { 0: { value: 'Sign' }, 513: { value: 'Text' } },
  }),
);

/** An item whose script and actions are gone in the new version. */
export const OLD_ARROW = composite(1, {
  'core::GltfContainer': { 0: model },
  [Script]: { 0: script('Showable.ts', {}, ['hide']) },
  [Actions]: {
    0: {
      id: '{self}',
      value: [
        {
          name: 'Hide',
          type: 'call_script_method',
          jsonPayload: '{"scriptPath":"{assetPath}/Showable.ts","methodName":"hide","params":{}}',
        },
      ],
    },
  },
});
export const NEW_ARROW = createAsset(
  'Arrow',
  composite(2, {
    'core::GltfContainer': { 0: model },
    'core::VisibilityComponent': { 0: { visible: true } },
  }),
);

const ADMIN_USERS = { me: true, sceneOwners: true, allowList: true, adminAllowList: [] };
export const OLD_ADMIN_TOOLS = composite(1, {
  'core::GltfContainer': { 0: model },
  'core::VisibilityComponent': { 0: { visible: false } },
  [AdminTools]: {
    0: {
      adminPermissions: 'PUBLIC',
      authorizedAdminUsers: ADMIN_USERS,
      moderationControl: { isEnabled: true, kickCoordinates: { x: 0, y: 0, z: 0 } },
      textAnnouncementControl: {
        isEnabled: true,
        playSoundOnEachAnnouncement: true,
        showAuthorOnEachAnnouncement: true,
      },
      videoControl: { isEnabled: true, videoPlayers: [] },
      smartItemsControl: { isEnabled: true, smartItems: [] },
      rewardsControl: { isEnabled: false, rewardItems: [] },
    },
  },
  [Config]: { 0: { isBasicViewEnabled: true, componentName: '', fields: [] } },
});
export const NEW_ADMIN_TOOLS = createAsset(
  'Admin Tools',
  composite(2, {
    [EditorComponentNames.Placeholder]: { 0: { src: '{assetPath}/model.glb' } },
    [Script]: {
      0: script('AdminTools.ts', {
        adminPermissions: { type: 'enum', value: 'PUBLIC', options: ['PUBLIC', 'PRIVATE'] },
        authorizedAdminUsers: {
          type: 'object',
          value: ADMIN_USERS,
          fields: {
            me: { type: 'boolean', value: true },
            sceneOwners: { type: 'boolean', value: true },
            allowList: { type: 'boolean', value: true },
            adminAllowList: { type: 'array', value: [], item: { type: 'string', value: '' } },
          },
        },
      }),
    },
  }),
);

/** A scene held in memory, with the files that its items were placed from. */
export function createScene() {
  const { engine } = createEngineContext();
  const enumEntity = createEnumEntityId(engine);
  const files = new Map<string, AssetComposite>();
  const dataLayer = {
    getFile: async ({ path }: { path: string }) => {
      const file = files.get(path);
      if (!file) throw new Error(`No file at ${path}`);
      return { content: new TextEncoder().encode(JSON.stringify(file)) };
    },
  };

  const get = <T>(entity: Entity, name: string) =>
    (engine.getComponent(name) as unknown as { getOrNull(entity: Entity): T | null }).getOrNull(
      entity,
    );
  const set = (entity: Entity, name: string, value: object) =>
    (
      engine.getComponent(name) as unknown as {
        createOrReplace(entity: Entity, value: object): void;
      }
    ).createOrReplace(entity, value);

  const remove = (entity: Entity, name: string) => {
    (engine.getComponent(name) as unknown as { deleteFrom(entity: Entity): void }).deleteFrom(
      entity,
    );
  };

  return {
    engine,
    files,
    dataLayer,
    get,
    set,
    remove,
    /** Places the item as a scene from before recorded versions has it, or as it has it now. */
    place(
      asset: Asset,
      placed: AssetComposite,
      { recorded = false, parent = ROOT as Entity } = {},
    ): Entity {
      const folder = `assets/asset-packs/${getAssetFolderName(asset)}`;
      files.set(`${folder}/composite.json`, structuredClone(placed));
      const position = { x: 4, y: 0, z: 4 };
      const entity = addAsset(engine)(
        parent,
        'model.glb',
        asset.name,
        position,
        folder,
        enumEntity,
        structuredClone(placed),
        asset.id,
      );
      if (!recorded) remove(entity, EditorComponentNames.SmartItem);
      return entity;
    },
    childrenOf: (parent: Entity) =>
      [...engine.getEntitiesWith(engine.getComponent('core::Transform'))].filter(
        ([entity]) => get<{ parent?: Entity }>(entity, 'core::Transform')?.parent === parent,
      ),
    params(entity: Entity): Record<string, unknown> {
      const [{ layout }] = get<{ value: { layout: string }[] }>(entity, Script)!.value;
      return Object.fromEntries(
        Object.entries<{ value: unknown }>(JSON.parse(layout).params).map(([name, param]) => [
          name,
          param.value,
        ]),
      );
    },
    find: (...assets: Asset[]) => findOutdatedItems(engine, dataLayer, toCatalog(assets)),
    async update(...assets: Asset[]) {
      const plans = planUpdate(
        engine,
        await findOutdatedItems(engine, dataLayer, toCatalog(assets)),
      );
      applyUpdate(engine, plans);
      return plans.flatMap(({ notices }) => notices);
    },
  };
}

export const toCatalog = (assets: Asset[]) => [{ id: 'pack', assets }] as unknown as AssetPack[];

export const childOf = (engine: IEngine, parent: Entity): Entity => {
  const Transform = engine.getComponent('core::Transform') as unknown as {
    getOrNull(entity: Entity): { parent?: Entity } | null;
  };
  for (const [entity] of engine.getEntitiesWith(engine.getComponent('core::Transform'))) {
    if (Transform.getOrNull(entity)?.parent === parent) return entity;
  }
  throw new Error(`Entity ${parent} has no children`);
};
