import { ScreenshotTools, Vector3 } from '@babylonjs/core';
import type { Entity, IEngine } from '@dcl/ecs';
import { EntityState, Name as NameEngine } from '@dcl/ecs';
import type { Transport } from '@dcl/mini-rpc';
import { RPC } from '@dcl/mini-rpc';

import { type Store } from '../../../redux/store';
import { type createOperations } from '../../sdk/operations';
import { type initRenderer } from '../../babylon/setup/init';
import type { AssetsTab, PanelName, SceneInspectorTab } from '../../../redux/ui/types';
import { setHasCustomCode } from '../../../redux/scene-metrics';
import { type SceneMetrics } from '../../../redux/scene-metrics/types';
import {
  setDebugConsoleEnabled,
  setDebugConsoleDetached,
  setMobileDebugSessionEnabled,
} from '../../../redux/ui';
import * as debugLogStore from '../../logic/debug-log-store';
import * as mobileDebugStore from '../../logic/mobile-debug-store';
import { publishSceneBuildEvent, type SceneBuildEvent } from '../../logic/scene-build-events';
import { setFeatureFlags } from '../../../redux/feature-flags';
import { type EnumEntity } from '../../sdk/enum-entity';
import {
  EditorComponentNames,
  type EditorComponents,
  type SceneSpawnPoint,
} from '../../sdk/components';
import { resolveActiveSceneComponent } from '../../sdk/components/scene-metadata-version';
import { getViewportRect, type ViewportRect } from '../../logic/viewport-rect';
import {
  ANIMATED_PREVIEW_PATH,
  fetchLatestCatalog,
  getAssetById,
  getBuiltInEmote,
  isFileOnly,
} from '../../logic/catalog';
import {
  getAssetCatalog,
  getDataLayerInterface,
  refreshUndoRedoState,
} from '../../../redux/data-layer';
import { updateCanSave } from '../../../redux/app';
import { getConfig } from '../../logic/config';
import { forgetRiggedModels } from '../../logic/rigged-model-cache';
import { withAssetDir } from '../../data-layer/host/fs-utils';
import type { SessionRecorder } from '../../recorder';
import { isSdkTooOld } from '../../sdk/operations/add-asset/compatibility';
import { getSdkRequirement } from '../../sdk/operations/add-asset/scene-sdk';
import {
  fromSceneSpawnPoint,
  isSceneSpawnAxis,
  toSceneSpawnPoint,
  type SceneJsonSpawnPoint,
} from '../../data-layer/host/utils/component';

enum Method {
  TOGGLE_COMPONENT = 'toggle_component',
  TOGGLE_PANEL = 'toggle_panel',
  TOGGLE_GIZMOS = 'toggle_gizmos',
  SELECT_ASSETS_TAB = 'select_assets_tab',
  SELECT_SCENE_INSPECTOR_TAB = 'select_scene_inspector_tab',
  TOGGLE_SCENE_INSPECTOR_TAB = 'toggle_scene_inspector_tab',
  TOGGLE_GROUND_GRID = 'toggle_ground_grid',
  SET_CAMERA_POSITION = 'set_camera_position',
  SET_CAMERA_TARGET = 'set_camera_target',
  TAKE_SCREENSHOT = 'take_screenshot',
  SET_SCENE_CUSTOM_CODE = 'set_scene_custom_code',
  SET_DEBUG_CONSOLE_ENABLED = 'set_debug_console_enabled',
  SET_CONSOLE_DETACHED = 'set_console_detached',
  PUSH_DEBUG_LOGS = 'push_debug_logs',
  CLEAR_DEBUG_LOGS = 'clear_debug_logs',
  SET_FEATURE_FLAGS = 'set_feature_flags',
  PUSH_MOBILE_DEBUG_ENTRIES = 'push_mobile_debug_entries',
  SET_MOBILE_DEBUG_SESSION_ENABLED = 'set_mobile_debug_session_enabled',
  // A scene build cycle relayed by the host (triggering file, then bundle); drives Bevy hot reload.
  NOTIFY_SCENE_BUILD = 'notify_scene_build',
  // Assets changed on disk; re-fetch the catalog so the explorer refreshes (#512).
  NOTIFY_ASSETS_CHANGED = 'notify_assets_changed',
  // Scene-graph mutations for the AI assistant, run through the real operations layer (so undo and autosave apply).
  CREATE_ENTITY = 'create_entity',
  REMOVE_ENTITY = 'remove_entity',
  SET_PARENT = 'set_parent',
  SET_COMPONENT = 'set_component',
  REMOVE_COMPONENT = 'remove_component',
  ATTACH_SCRIPT = 'attach_script',
  SEARCH_CATALOG = 'search_catalog',
  PLACE_SMART_ITEM = 'place_smart_item',
  UNDO = 'undo',
  GET_SCENE_METRICS = 'get_scene_metrics',
  GET_SELECTION = 'get_selection',
  CLEAR_SELECTION = 'clear_selection',
  GET_SCENE_SETTINGS = 'get_scene_settings',
  SET_SCENE_SETTINGS = 'set_scene_settings',
  GET_VIEWPORT_RECT = 'get_viewport_rect',
  SAVE_SCENE = 'save_scene',
  SET_RECORDING = 'set_recording',
}

// A Smart Items catalog row; `builtInEmote` marks an avatar animation, played by name and never placed.
type CatalogHit = {
  id: string;
  name: string;
  category: string;
  tags: string[];
  builtInEmote?: string;
};

type Params = {
  [Method.TOGGLE_COMPONENT]: { component: string; enabled: boolean };
  [Method.TOGGLE_PANEL]: { panel: `${PanelName}`; enabled: boolean };
  [Method.TOGGLE_GIZMOS]: { enabled: boolean };
  [Method.SELECT_ASSETS_TAB]: { tab: `${AssetsTab}` };
  [Method.SELECT_SCENE_INSPECTOR_TAB]: { tab: `${SceneInspectorTab}` };
  [Method.TOGGLE_SCENE_INSPECTOR_TAB]: { tab: `${SceneInspectorTab}`; enabled: boolean };
  [Method.TOGGLE_GROUND_GRID]: { enabled: boolean };
  [Method.SET_CAMERA_POSITION]: { x: number; y: number; z: number };
  [Method.SET_CAMERA_TARGET]: { x: number; y: number; z: number };
  [Method.TAKE_SCREENSHOT]: { width: number; height: number; precision?: number };
  [Method.SET_SCENE_CUSTOM_CODE]: { hasCustomCode: boolean };
  [Method.SET_DEBUG_CONSOLE_ENABLED]: { enabled: boolean };
  [Method.SET_CONSOLE_DETACHED]: { detached: boolean };
  [Method.PUSH_DEBUG_LOGS]: { logs: string[] };
  [Method.CLEAR_DEBUG_LOGS]: Record<string, never>;
  [Method.SET_FEATURE_FLAGS]: { flags: Record<string, boolean> };
  [Method.PUSH_MOBILE_DEBUG_ENTRIES]: { entries: unknown[] };
  [Method.SET_MOBILE_DEBUG_SESSION_ENABLED]: {
    enabled: boolean;
    sessions: {
      id: number;
      sessionId: string | null;
      deviceName: string | null;
      status: 'active' | 'ended';
      messageCount: number;
    }[];
  };
  [Method.NOTIFY_SCENE_BUILD]: SceneBuildEvent;
  /** `paths`: the changed files, relative to the project; omitted when unknown. */
  [Method.NOTIFY_ASSETS_CHANGED]: { paths?: string[] };
  [Method.CREATE_ENTITY]: { name?: string; parent?: number };
  [Method.REMOVE_ENTITY]: { entity: number };
  [Method.SET_PARENT]: { entity: number; parent: number };
  [Method.SET_COMPONENT]: { entity: number; component: string; value: Record<string, unknown> };
  [Method.REMOVE_COMPONENT]: { entity: number; component: string };
  [Method.ATTACH_SCRIPT]: { entity: number; path: string; priority?: number };
  [Method.SEARCH_CATALOG]: { query?: string; limit?: number };
  [Method.PLACE_SMART_ITEM]: {
    assetId: string;
    name?: string;
    position?: { x: number; y: number; z: number };
  };
  [Method.UNDO]: Record<string, never>;
  [Method.GET_SCENE_METRICS]: Record<string, never>;
  [Method.GET_SELECTION]: Record<string, never>;
  [Method.CLEAR_SELECTION]: Record<string, never>;
  [Method.GET_SCENE_SETTINGS]: Record<string, never>;
  [Method.SET_SCENE_SETTINGS]: Record<string, unknown>;
  [Method.GET_VIEWPORT_RECT]: Record<string, never>;
  [Method.SAVE_SCENE]: Record<string, never>;
  [Method.SET_RECORDING]: { enabled: boolean };
};

type Result = {
  [Method.TOGGLE_COMPONENT]: void;
  [Method.TOGGLE_PANEL]: void;
  [Method.TOGGLE_GIZMOS]: void;
  [Method.SELECT_ASSETS_TAB]: void;
  [Method.SELECT_SCENE_INSPECTOR_TAB]: void;
  [Method.TOGGLE_SCENE_INSPECTOR_TAB]: void;
  [Method.TOGGLE_GROUND_GRID]: void;
  [Method.SET_CAMERA_POSITION]: void;
  [Method.SET_CAMERA_TARGET]: void;
  [Method.TAKE_SCREENSHOT]: string;
  [Method.SET_SCENE_CUSTOM_CODE]: void;
  [Method.SET_DEBUG_CONSOLE_ENABLED]: void;
  [Method.SET_CONSOLE_DETACHED]: void;
  [Method.PUSH_DEBUG_LOGS]: void;
  [Method.CLEAR_DEBUG_LOGS]: void;
  [Method.SET_FEATURE_FLAGS]: void;
  [Method.PUSH_MOBILE_DEBUG_ENTRIES]: void;
  [Method.SET_MOBILE_DEBUG_SESSION_ENABLED]: void;
  [Method.NOTIFY_SCENE_BUILD]: void;
  [Method.NOTIFY_ASSETS_CHANGED]: void;
  [Method.CREATE_ENTITY]: { entity: number };
  [Method.REMOVE_ENTITY]: { entity: number };
  [Method.SET_PARENT]: { entity: number; parent: number };
  [Method.SET_COMPONENT]: { entity: number; component: string };
  [Method.REMOVE_COMPONENT]: { entity: number; component: string };
  [Method.ATTACH_SCRIPT]: { entity: number; path: string };
  [Method.SEARCH_CATALOG]: { total: number; results: CatalogHit[] };
  [Method.PLACE_SMART_ITEM]: { entity: number; name: string };
  [Method.UNDO]: { ok: true };
  [Method.GET_SCENE_METRICS]: {
    metrics: SceneMetrics;
    limits: SceneMetrics;
    entitiesOutOfBoundaries: number[];
  };
  [Method.GET_SELECTION]: { selected: { id: number; name: string }[] };
  [Method.CLEAR_SELECTION]: { ok: true };
  [Method.GET_SCENE_SETTINGS]: { settings: Record<string, unknown> };
  [Method.SET_SCENE_SETTINGS]: { settings: Record<string, unknown> };
  [Method.GET_VIEWPORT_RECT]: { rect: ViewportRect | null };
  [Method.SAVE_SCENE]: void;
  [Method.SET_RECORDING]: { ok: true };
};

// Validates an AI-supplied entity id, so a hallucinated number becomes a readable error, not CRDT corruption.
function requireEntity(engine: IEngine, id: number): Entity {
  const entity = id as Entity;
  if (entity === engine.RootEntity) return entity;
  if (engine.getEntityState(entity) === EntityState.UsedEntity) return entity;
  throw new Error(`No entity with id ${id} exists in the scene.`);
}

// Resolves a component by full name, short name or numeric id string; null when not registered.
function resolveComponent(engine: IEngine, nameOrId: string) {
  try {
    return engine.getComponent(nameOrId);
  } catch {
    /* not an exact registered name — fall through */
  }
  const asNum = Number(nameOrId);
  if (Number.isFinite(asNum)) {
    try {
      return engine.getComponent(asNum);
    } catch {
      /* not a valid id */
    }
  }
  for (const comp of engine.componentsIter()) {
    if (comp.componentName === nameOrId || comp.componentName.split('::').pop() === nameOrId) {
      return comp;
    }
  }
  return null;
}

const isParcelCoords = (value: unknown): value is { x: number; y: number } =>
  !!value &&
  Number.isInteger((value as { x: unknown }).x) &&
  Number.isInteger((value as { y: unknown }).y);

// Rejects a malformed layout here, not deep inside the CRDT serializer.
function assertSceneLayout(layout: unknown): void {
  const { base, parcels } = (layout ?? {}) as { base?: unknown; parcels?: unknown };
  if (!isParcelCoords(base)) throw new Error('layout.base must be integer { x, y } coords');
  if (!Array.isArray(parcels) || parcels.length === 0 || !parcels.every(isParcelCoords)) {
    throw new Error('layout.parcels must be a non-empty array of integer { x, y } coords');
  }
}

export class SceneServer extends RPC<Method, Params, Result> {
  // `renderer` (Babylon internals) is optional and only the camera and screenshot handlers need it;
  // every other handler is renderer-agnostic. `takeScreenshot` fills the gap for other renderers.
  // Babylon's own screenshot handler wins when present.
  constructor(
    transport: Transport,
    store: Store,
    renderer?: ReturnType<typeof initRenderer>,
    takeScreenshot?: (width: number, height: number, precision?: number) => Promise<string>,
    // Operations layer and engine for the AI assistant's scene mutations; optional in standalone setups.
    operations?: ReturnType<typeof createOperations>,
    engine?: IEngine,
    // Network-id allocator, needed by addAsset for Smart Items with sync components.
    enumEntity?: EnumEntity,
    // Hides editor gizmos and helpers for a Babylon capture; returns the restore function.
    hideEditorHelpers?: () => () => void,
    // Session recording for the AI assistant; without it set_recording only acknowledges.
    recorder?: Pick<SessionRecorder, 'setEnabled'>,
  ) {
    super('SceneRpcInbound', transport);

    this.handle('toggle_component', async ({ component, enabled }) => {
      store.dispatch({ type: 'ui/toggleComponent', payload: { component, enabled } });
    });

    this.handle('toggle_panel', async ({ panel, enabled }) => {
      store.dispatch({ type: 'ui/togglePanel', payload: { panel, enabled } });
    });

    this.handle('toggle_gizmos', async ({ enabled }) => {
      store.dispatch({ type: 'ui/toggleGizmos', payload: { enabled } });
    });

    this.handle('select_assets_tab', async ({ tab }) => {
      store.dispatch({ type: 'ui/selectAssetsTab', payload: { tab } });
    });

    this.handle('select_scene_inspector_tab', async ({ tab }) => {
      store.dispatch({ type: 'ui/selectSceneInspectorTab', payload: { tab } });
    });

    this.handle('toggle_scene_inspector_tab', async ({ tab, enabled }) => {
      store.dispatch({ type: 'ui/toggleSceneInspectorTab', payload: { tab, enabled } });
    });

    this.handle('toggle_ground_grid', async ({ enabled }) => {
      store.dispatch({ type: 'ui/toggleGroundGrid', payload: { enabled } });
    });

    // Scene metrics for the AI assistant. Read-only; Babylon populates them, so under Bevy they are zeros.
    this.handle('get_scene_metrics', async () => {
      const sm = store.getState().sceneMetrics;
      return {
        metrics: sm.metrics,
        limits: sm.limits,
        entitiesOutOfBoundaries: sm.entitiesOutOfBoundaries,
      };
    });

    // Camera + screenshot need the Babylon internals; only wired when present.
    if (renderer) {
      const camera = renderer.editorCamera.getCamera();

      this.handle('set_camera_position', async ({ x, y, z }) => {
        camera.position.set(x, y, z);
      });

      this.handle('set_camera_target', async ({ x, y, z }) => {
        camera.setTarget(new Vector3(x, y, z));
      });

      // The capture copies the canvas next frame; helpers stay hidden until it is taken.
      this.handle('take_screenshot', async ({ width, height, precision }) => {
        const restoreEditorHelpers = hideEditorHelpers?.();
        try {
          return await ScreenshotTools.CreateScreenshotAsync(renderer.engine, camera, {
            width,
            height,
            precision,
          });
        } finally {
          restoreEditorHelpers?.();
        }
      });
    } else if (takeScreenshot) {
      // Non-Babylon renderer (Bevy): captures via its own screenshot path.
      this.handle('take_screenshot', async ({ width, height, precision }) => {
        return takeScreenshot(width, height, precision);
      });
    }

    this.handle('set_scene_custom_code', async ({ hasCustomCode }) => {
      store.dispatch(setHasCustomCode(hasCustomCode));
    });

    this.handle('set_debug_console_enabled', async ({ enabled }) => {
      store.dispatch(setDebugConsoleEnabled({ enabled }));
    });

    this.handle('set_console_detached', async ({ detached }) => {
      store.dispatch(setDebugConsoleDetached({ detached }));
    });

    this.handle('push_debug_logs', async ({ logs }) => {
      debugLogStore.push(logs);
    });

    this.handle('clear_debug_logs', async () => {
      debugLogStore.clear();
    });

    this.handle('set_feature_flags', async ({ flags }) => {
      store.dispatch(setFeatureFlags(flags));
    });

    this.handle('push_mobile_debug_entries', async ({ entries }) => {
      mobileDebugStore.pushEntries(entries);
    });

    this.handle('notify_scene_build', async event => {
      if (event.kind === 'bundle-saved') {
        publishSceneBuildEvent({ kind: 'bundle-saved' });
      } else if (event.kind === 'rebuild' && typeof event.file === 'string') {
        publishSceneBuildEvent({ kind: 'rebuild', file: event.file });
      }
    });

    // A file landed in assets/ from outside the editor; the takeLatest saga collapses a burst into one fetch.
    this.handle('notify_assets_changed', async ({ paths }) => {
      // Drop what was read from those files; no names means drop everything.
      forgetRiggedModels(paths);
      store.dispatch(getAssetCatalog());
    });

    this.handle('set_mobile_debug_session_enabled', async ({ enabled, sessions }) => {
      store.dispatch(setMobileDebugSessionEnabled({ enabled }));
      mobileDebugStore.updateSessions(sessions);
    });

    // Renderer-agnostic: the host calls this before publishing and it rejects if the flush fails.
    this.handle('save_scene', async () => {
      const dataLayer = getDataLayerInterface();
      if (!dataLayer) throw new Error('Data layer is not connected');
      await dataLayer.save({});
      store.dispatch(updateCanSave({ dirty: false }));
    });

    // Viewport screen rect in inspector-window coords, to crop a compositor screenshot (#1526).
    this.handle('get_viewport_rect', async () => ({ rect: getViewportRect() }));

    // Resolves after a stop flushes the capture, so the host reads a complete timeline.
    this.handle('set_recording', async ({ enabled }) => {
      await recorder?.setEnabled(enabled);
      return { ok: true as const };
    });

    // Scene-graph mutations (AI assistant), each followed by operations.dispatch(), so the change
    // is undoable and autosaved like a manual edit.
    if (operations && engine) {
      this.handle('create_entity', async ({ name, parent }) => {
        const parentEntity =
          parent === undefined ? engine.RootEntity : requireEntity(engine, parent);
        const entity = operations.addChild(parentEntity, name ?? 'Entity');
        await operations.dispatch();
        return { entity: entity as number };
      });

      this.handle('remove_entity', async ({ entity }) => {
        operations.removeEntity(requireEntity(engine, entity));
        await operations.dispatch();
        return { entity };
      });

      this.handle('set_parent', async ({ entity, parent }) => {
        operations.setParent(requireEntity(engine, entity), requireEntity(engine, parent));
        await operations.dispatch();
        return { entity, parent };
      });

      this.handle('set_component', async ({ entity, component, value }) => {
        const target = requireEntity(engine, entity);
        const comp = resolveComponent(engine, component);
        if (comp === null) throw new Error(`Unknown component "${component}".`);
        if (comp.has(target)) {
          operations.updateValue(comp as never, target, value);
        } else {
          operations.addComponent(target, comp.componentId, value);
        }
        await operations.dispatch();
        return { entity, component: comp.componentName };
      });

      this.handle('remove_component', async ({ entity, component }) => {
        const target = requireEntity(engine, entity);
        const comp = resolveComponent(engine, component);
        if (comp === null) throw new Error(`Unknown component "${component}".`);
        operations.removeComponent(target, comp as never);
        await operations.dispatch();
        return { entity, component: comp.componentName };
      });

      // Attach a Script component pointing at a source file the assistant already wrote
      // (with its own file tools). Appends to any existing scripts; a duplicate path is a
      // no-op. Does not write the file itself.
      this.handle('attach_script', async ({ entity, path, priority }) => {
        type ScriptEntry = { path: string; priority: number; layout?: string };
        const Script = engine.getComponent(EditorComponentNames.Script) as unknown as {
          getOrNull: (e: Entity) => { value: ScriptEntry[] } | null;
          createOrReplace: (e: Entity, v: { value: ScriptEntry[] }) => void;
        };
        const target = requireEntity(engine, entity);
        const current: ScriptEntry[] = Script.getOrNull(target)?.value ?? [];
        if (!current.some(s => s.path === path)) {
          Script.createOrReplace(target, {
            value: [...current, { path, priority: priority ?? 0, layout: '{"params":{}}' }],
          });
          await operations.dispatch();
        }
        return { entity, path };
      });

      // Read-only search over the Smart Items catalog (asset-packs).
      this.handle('search_catalog', async ({ query, limit }) => {
        const packs = await fetchLatestCatalog();
        const all: CatalogHit[] = packs.flatMap(p =>
          p.assets.map(a => ({
            id: a.id,
            name: a.name,
            category: a.category,
            tags: a.tags ?? [],
            ...(a.builtInEmote ? { builtInEmote: a.builtInEmote } : {}),
          })),
        );
        const q = (query ?? '').trim().toLowerCase();
        const matched =
          q === ''
            ? all
            : all.filter(
                a =>
                  a.name.toLowerCase().includes(q) ||
                  a.id.toLowerCase().includes(q) ||
                  a.category.toLowerCase().includes(q) ||
                  a.tags.some(t => t.toLowerCase().includes(q)),
              );
        return { total: matched.length, results: matched.slice(0, limit ?? 30) };
      });

      // Imports a catalog item's files into the project, then spawns it through addAsset.
      this.handle('place_smart_item', async ({ assetId, name, position }) => {
        if (enumEntity === undefined) {
          throw new Error('Smart items are unavailable in this session.');
        }
        let found = getAssetById(assetId);
        if (!found) {
          await fetchLatestCatalog(); // catalog may not be warmed yet
          found = getAssetById(assetId);
        }
        if (!found) {
          throw new Error(`No catalog asset with id "${assetId}". Use search_catalog first.`);
        }
        const asset = found;
        const builtInEmote = getBuiltInEmote(asset);
        if (builtInEmote) {
          throw new Error(
            `"${asset.name}" is a built-in avatar animation that every scene can already play, so there is nothing to place. Play it from scene code with triggerEmote({ predefinedEmote: '${builtInEmote}' }) from '~system/RestrictedActions'.`,
          );
        }
        if (isFileOnly(asset)) {
          throw new Error(
            `"${asset.name}" is a file-only asset (e.g. an avatar animation) with no entity to place. Ask the user to drag it into the scene, which adds its files to the local assets, then reference the file from scene code.`,
          );
        }
        // Same SDK check as a catalog drop: the item's script may need components an older SDK lacks.
        const sdkRequirement = await getSdkRequirement(asset.minSdkVersion);
        if (isSdkTooOld(sdkRequirement)) {
          throw new Error(
            `"${asset.name}" needs @dcl/sdk ${sdkRequirement.required} or newer, and this scene has ${sdkRequirement.installed}. Ask the user to update the scene's SDK first, then place it again.`,
          );
        }
        const dataLayer = getDataLayerInterface();
        if (dataLayer === undefined) throw new Error('The data layer is not connected.');

        // Import under assets/asset-packs/<pkg>/, the layout drag-and-drop uses.
        const pkg = asset.name.trim().replaceAll(' ', '_').toLowerCase();
        const contentBase = getConfig().contentUrl;
        const content = new Map<string, Uint8Array>();
        for (const [rel, hash] of Object.entries(asset.contents)) {
          if (rel === ANIMATED_PREVIEW_PATH) continue;
          const res = await fetch(`${contentBase}/contents/${hash}`);
          if (!res.ok) throw new Error(`Failed to fetch "${rel}" (HTTP ${res.status}).`);
          content.set(rel, new Uint8Array(await res.arrayBuffer()));
        }
        await dataLayer.importAsset({
          content,
          basePath: withAssetDir('asset-packs'),
          assetPackageName: pkg,
        });

        const base = `${withAssetDir('asset-packs')}/${pkg}`;
        const src = Object.keys(asset.contents).find(k => /\.(glb|gltf)$/i.test(k)) ?? '';
        const pos = position ?? { x: 8, y: 0, z: 8 };
        const entity = operations.addAsset(
          engine.RootEntity,
          src,
          name ?? asset.name,
          pos,
          base,
          enumEntity,
          asset.composite,
          asset.id,
          false,
        );
        await operations.dispatch();
        return { entity: entity as number, name: name ?? asset.name };
      });

      // Undo one step of shared history; the panel calls it once per AI undo entry.
      this.handle('undo', async () => {
        await getDataLayerInterface()?.undo({});
        store.dispatch(refreshUndoRedoState());
        return { ok: true as const };
      });

      // The user's selection, read from the live engine. Reserved entities (Player, Camera) are
      // labelled as the entity tree labels them (#1507, #1511).
      this.handle('get_selection', async () => {
        const Selection = engine.getComponent(
          EditorComponentNames.Selection,
        ) as EditorComponents['Selection'];
        const Name = engine.getComponent(NameEngine.componentName) as typeof NameEngine;
        const label = (entity: Entity): string => {
          if (entity === engine.PlayerEntity) return 'Player';
          if (entity === engine.CameraEntity) return 'Camera';
          return Name.getOrNull(entity)?.value ?? '';
        };
        const selected: { id: number; name: string }[] = [];
        for (const [entity] of engine.getEntitiesWith(Selection)) {
          // The scene root does not count as a selection.
          if (entity === engine.RootEntity) continue;
          selected.push({ id: entity as number, name: label(entity) });
        }
        return { selected };
      });

      // Clears selection without marking the scene dirty, since selection is editor-only state.
      this.handle('clear_selection', async () => {
        const Selection = engine.getComponent(
          EditorComponentNames.Selection,
        ) as EditorComponents['Selection'];
        for (const [entity] of engine.getEntitiesWith(Selection)) {
          Selection.deleteFrom(entity);
        }
        await operations.dispatch({ dirty: false });
        return { ok: true as const };
      });

      // Scene settings from the versioned SceneMetadata on the root (#1527). Spawn axes convert to the
      // OneOf `{ $case, value }` shape, since a bare value crashes older data layers.
      const readSceneSettings = () => {
        const Scene = resolveActiveSceneComponent(engine);
        const settings = (Scene.getOrNull(engine.RootEntity) ?? {}) as Record<string, unknown>;
        const spawnPoints = settings.spawnPoints as SceneSpawnPoint[] | undefined;
        return spawnPoints
          ? { ...settings, spawnPoints: spawnPoints.map(fromSceneSpawnPoint) }
          : settings;
      };

      this.handle('get_scene_settings', async () => ({ settings: readSceneSettings() }));

      this.handle('set_scene_settings', async patch => {
        const spawnPoints = patch.spawnPoints as SceneJsonSpawnPoint[] | undefined;
        if (spawnPoints !== undefined && !Array.isArray(spawnPoints)) {
          throw new Error('spawnPoints must be an array');
        }
        spawnPoints?.forEach((spawnPoint, index) => {
          for (const axis of ['x', 'y', 'z'] as const) {
            if (!isSceneSpawnAxis(spawnPoint?.position?.[axis])) {
              throw new Error(
                `spawnPoints[${index}].position.${axis} must be a number or a [min, max] pair of numbers`,
              );
            }
          }
        });
        if (patch.layout !== undefined) assertSceneLayout(patch.layout);
        const Scene = resolveActiveSceneComponent(engine);
        const current = (Scene.getOrNull(engine.RootEntity) ?? {}) as Record<string, unknown>;
        operations.updateValue(Scene as never, engine.RootEntity, {
          ...current,
          ...patch,
          ...(spawnPoints && { spawnPoints: spawnPoints.map(toSceneSpawnPoint) }),
        });
        await operations.dispatch();
        return { settings: readSceneSettings() };
      });
    }
  }
}
