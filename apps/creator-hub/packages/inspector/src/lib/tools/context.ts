import type { Entity, IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';
import { getComponentEntityTree, Name as NameEngine, Transform as TransformEngine } from '@dcl/ecs';

import {
  groundHasHole,
  groundHeightAt,
  groundHoleFloorAt,
  raycastGround,
  raycastGroundHole,
} from '../logic/ground';
import { markOwnWrite } from '../logic/own-writes';
import { getParentPath } from '../data-layer/host/fs-utils';
import { DEFAULT_UNDO_MAX_SIZE } from '../data-layer/host/utils/undo-redo-array';
import type { Operations } from '../sdk/operations';
import { canHoldChildren, canRearrange } from '../sdk/levels';
import { EditorComponentNames } from '../sdk/components';
import { isTop } from '../sdk/stage';
import { getLatestVersionName } from '../sdk/components/versioning/registry';
import { resolveActiveSceneComponent } from '../sdk/components/scene-metadata-version';
import type { RendererToolSurface } from '../renderer/types';
import type { ToolManifest } from './manifest';
import { onHistoryApplied } from './history';
import {
  assertComponentAllowed,
  assertFileAllowed,
  assertFileReadable,
  isFileReadable,
  normalizeScenePath,
  ToolPermissionError,
} from './manifest';
import type { EcsEdit, EntityRef, ToolCatalog, ToolCommit, ToolContext } from './types';

/** The slice of the data layer a tool context needs; every host has these methods. */
export type ToolDataLayer = {
  getFile(req: { path: string }): Promise<{ content: Uint8Array }>;
  getFilesSizes(req: {
    path: string;
    ignore: string[];
  }): Promise<{ files: { path: string; size?: number }[] }>;
  importAsset(req: {
    content: Map<string, Uint8Array>;
    basePath: string;
    assetPackageName: string;
    editFollows?: boolean;
  }): Promise<unknown>;
  /**
   * Deletes files in the undo step of the `importAsset` just before it and the scene change
   * that follows. Resolves with the ones deleted: none on a host that can't join them.
   */
  removeReplaced(req: { filePaths: string[] }): Promise<{ removed: string[] }>;
  /** Housekeeping deletes; a host may skip them when an undo step could need the file. */
  removeFiles(req: { filePaths: string[] }): Promise<unknown>;
  /** Deletes files no undo step knows (written with `saveFile`), on every host. */
  discardFiles(req: { filePaths: string[] }): Promise<unknown>;
  saveFile(req: { path: string; content: Uint8Array }): Promise<unknown>;
};

type AnyComponent = LastWriteWinElementSetComponentDefinition<any>;

/**
 * Most bytes the files of one commit, written and deleted, may come to. The host keeps both in
 * the undo step and drops a step at its size cap, which would leave the edit with no undo.
 */
const MAX_STEP_BYTES = DEFAULT_UNDO_MAX_SIZE * 0.9;
/** A commit that writes little and deletes no more files than this is not measured. */
const FEW_FILES = 16;

const TRANSFORM = TransformEngine.componentName;
const SCENE_METADATA = 'inspector::SceneMetadata';

/** Editor components are versioned (`inspector::Lock` may live as `inspector::Lock-v1`). */
function resolveComponentName(name: string): string {
  if (!name.startsWith('inspector::')) return name;
  try {
    return getLatestVersionName(name);
  } catch {
    return name;
  }
}

const isRef = (e: EntityRef): e is { ref: string } => typeof e === 'object' && e !== null;

/**
 * Build the context a tool runs with: every read and write is checked against the tool's
 * manifest, values cross as copies, and `commit` turns files plus ECS edits into one
 * undo step (one `importAsset`, whose file entry the host holds open for the CRDT changes
 * that follow, then one dispatch).
 */
export function createToolContext(options: {
  manifest: ToolManifest;
  engine: IEngine;
  operations: Pick<Operations, 'addChild' | 'removeEntity' | 'updateSelectedEntities' | 'dispatch'>;
  dataLayer: ToolDataLayer;
  surface: RendererToolSurface | null;
  /** The editor's asset-pack catalog, handed to tools with the `catalog` permission. */
  catalog?: ToolCatalog;
}): ToolContext {
  const { manifest, engine, operations, dataLayer, surface } = options;
  const catalog = manifest.permissions.catalog ? (options.catalog ?? null) : null;
  const writtenUntracked = new Set<string>();

  const component = (name: string): AnyComponent => {
    assertComponentAllowed(manifest, name);
    // The Bevy host may keep the scene's metadata in an older version than this editor's latest.
    const found = (
      name === SCENE_METADATA
        ? resolveActiveSceneComponent(engine)
        : engine.getComponentOrNull(resolveComponentName(name))
    ) as AnyComponent | null;
    if (!found) throw new Error(`Unknown component "${name}"`);
    return found;
  };

  /** The entity and everything under it (removal takes the whole tree) is the tool's. */
  const ownsWholeEntity = (entity: Entity) => {
    const Transform = engine.getComponent(TRANSFORM) as typeof TransformEngine;
    for (const member of getComponentEntityTree(engine, entity, Transform)) {
      if (!ownsEntity(member)) return false;
    }
    return true;
  };

  const ownsEntity = (entity: Entity) => {
    // What every entity the tool creates carries besides its own components, and what the editor
    // adds to one the creator selects (TransformConfig) or hides.
    const own = new Set([
      ...manifest.permissions.components.map(resolveComponentName),
      NameEngine.componentName,
      EditorComponentNames.Nodes,
      EditorComponentNames.Selection,
      EditorComponentNames.TransformConfig,
      EditorComponentNames.Hide,
    ]);
    for (const c of engine.componentsIter()) {
      if (c.has(entity) && !own.has(c.componentName)) return false;
    }
    return true;
  };

  const validate = (commit: ToolCommit) => {
    for (const path of [...Object.keys(commit.files ?? {}), ...(commit.remove ?? [])]) {
      assertFileAllowed(manifest, path);
    }
    const refs = new Set<string>();
    for (const edit of commit.ecs ?? []) {
      if (edit.op === 'createEntity') {
        if (refs.has(edit.ref)) throw new Error(`Duplicate entity ref "${edit.ref}"`);
        refs.add(edit.ref);
        for (const name of Object.keys(edit.components ?? {})) component(name);
        component(TRANSFORM);
        if (typeof edit.parent === 'number' && !canHoldChildren(engine, edit.parent)) {
          throw new Error(
            `Entity ${edit.parent} is in a copy of a level, which takes no new parts`,
          );
        }
      } else if (edit.op === 'put') {
        component(edit.component);
        if (isRef(edit.entity) && !refs.has(edit.entity.ref)) {
          throw new Error(`Unknown entity ref "${edit.entity.ref}"`);
        }
      } else if (edit.op === 'removeEntity') {
        if (isTop(engine, edit.entity)) {
          throw new Error('This one holds the rest of the level, so it has to stay.');
        }
        if (!canRearrange(engine, edit.entity)) {
          throw new Error(`Entity ${edit.entity} is a part of a copy of a level`);
        }
        if (!ownsWholeEntity(edit.entity)) {
          throw new ToolPermissionError(
            manifest.id,
            `entity ${edit.entity}, which has components outside its permissions`,
          );
        }
      }
    }
  };

  const applyEcs = (edits: EcsEdit[]) => {
    const created = new Map<string, Entity>();
    const resolve = (e: EntityRef): Entity => (isRef(e) ? created.get(e.ref)! : e);
    for (const edit of edits) {
      switch (edit.op) {
        case 'createEntity': {
          const parent = edit.parent === undefined ? engine.RootEntity : resolve(edit.parent);
          const entity = operations.addChild(parent, edit.name);
          created.set(edit.ref, entity);
          for (const [name, value] of Object.entries(edit.components ?? {})) {
            const next = name === TRANSFORM ? { ...(value as object), parent } : value;
            component(name).createOrReplace(entity, structuredClone(next));
          }
          break;
        }
        case 'put': {
          const entity = resolve(edit.entity);
          const target = component(edit.component);
          const value =
            edit.component === TRANSFORM
              ? { ...(edit.value as object), parent: (target.getOrNull(entity) as any)?.parent }
              : edit.value;
          target.createOrReplace(entity, structuredClone(value));
          break;
        }
        case 'removeEntity':
          operations.removeEntity(edit.entity);
          break;
      }
    }
  };

  /** Call back after any change to the components' values, `of` telling which count. */
  const watch = (
    watched: AnyComponent[],
    cb: () => void,
    of = (entity: Entity, value: unknown) => `${entity}:${JSON.stringify(value)}`,
  ) => {
    const systemName = `editor-tool:${manifest.id}:${Math.random().toString(36).slice(2)}`;
    const signature = () =>
      watched
        .map(c => Array.from(engine.getEntitiesWith(c), ([e, value]) => of(e, value)).join('|'))
        .join('#');
    let last = signature();
    engine.addSystem(
      () => {
        const next = signature();
        if (next === last) return;
        last = next;
        cb();
      },
      undefined,
      systemName,
    );
    return () => void engine.removeSystem(systemName);
  };

  /** The files of `paths` whose bytes fit in one undo step beside the ones written. */
  const fitInStep = async (paths: string[], written: number): Promise<string[]> => {
    if (paths.length <= FEW_FILES && written < MAX_STEP_BYTES / 2) return paths;
    const sizes = new Map<string, number>();
    for (const folder of new Set(paths.map(getParentPath))) {
      const { files } = await dataLayer.getFilesSizes({ path: folder, ignore: [] });
      for (const { path, size } of files) sizes.set(path, size ?? 0);
    }
    let total = written;
    return paths.filter(path => {
      const size = sizes.get(path) ?? 0;
      if (total + size > MAX_STEP_BYTES) return false;
      total += size;
      return true;
    });
  };

  const Selection = engine.getComponentOrNull(EditorComponentNames.Selection) as AnyComponent;
  const reserved = new Set([engine.RootEntity, engine.PlayerEntity, engine.CameraEntity]);

  return {
    manifest,
    surface,
    selection: manifest.permissions.selection
      ? {
          get: () =>
            Array.from(engine.getEntitiesWith(Selection), ([entity]) => entity).filter(
              entity => !reserved.has(entity),
            ),
          async set(entities) {
            operations.updateSelectedEntities(entities, 'replace');
            await operations.dispatch();
          },
          onChange: cb => watch([Selection], cb, String),
        }
      : null,
    catalog,
    ground: manifest.permissions.ground
      ? {
          heightAt: groundHeightAt,
          hasHole: groundHasHole,
          holeFloorAt: groundHoleFloorAt,
          raycast: raycastGround,
          raycastHole: raycastGroundHole,
        }
      : null,
    scene: {
      async layout() {
        // The Bevy host may speak an older SceneMetadata version than this editor's latest.
        const Scene = resolveActiveSceneComponent(engine);
        const { base, parcels } = Scene.get(engine.RootEntity).layout as {
          base: { x: number; y: number };
          parcels: { x: number; y: number }[];
        };
        return { base: { ...base }, parcels: parcels.map(p => ({ x: p.x, y: p.y })) };
      },
      async query(name) {
        const c = component(name);
        return Array.from(engine.getEntitiesWith(c), ([entity, value]) => ({
          entity,
          value: structuredClone(value),
        }));
      },
      async get(entity, name) {
        const value = component(name).getOrNull(entity);
        return value === null ? null : structuredClone(value);
      },
      onChange: (names, cb) => watch(names.map(component), cb),
      onHistory(cb) {
        return onHistoryApplied(cb);
      },
    },
    files: {
      async read(path) {
        const normalized = assertFileReadable(manifest, path);
        try {
          return (await dataLayer.getFile({ path: normalized })).content;
        } catch {
          return null;
        }
      },
      async list(folder) {
        const normalized = normalizeScenePath(folder);
        if (normalized === null)
          throw new ToolPermissionError(manifest.id, `the folder "${folder}"`);
        try {
          const { files } = await dataLayer.getFilesSizes({ path: normalized, ignore: [] });
          // Only what the tool may read, so a listing names no other file.
          return files
            .map(f => f.path)
            .filter(p => p.startsWith(`${normalized}/`) && isFileReadable(manifest, p));
        } catch {
          return [];
        }
      },
      async writeUntracked(files) {
        const entries = Object.entries(files).map(
          ([path, bytes]) => [assertFileAllowed(manifest, path), bytes] as const,
        );
        // The bundler may name these files as rebuild triggers; they are not code edits.
        for (const [path] of entries) {
          markOwnWrite(path);
          writtenUntracked.add(path);
        }
        await Promise.all(entries.map(([path, content]) => dataLayer.saveFile({ path, content })));
      },
      async removeUntracked(paths) {
        const normalized = paths.map(p => assertFileAllowed(manifest, p));
        // What this context wrote outside the undo history no undo step can point at.
        const own = normalized.filter(p => writtenUntracked.has(p));
        const other = normalized.filter(p => !writtenUntracked.has(p));
        for (const path of own) writtenUntracked.delete(path);
        if (own.length > 0) await dataLayer.discardFiles({ filePaths: own });
        if (other.length > 0) await dataLayer.removeFiles({ filePaths: other });
      },
    },
    async commit(commit) {
      validate(commit);
      const files = Object.entries(commit.files ?? {});
      // A file saved here is in the undo history from now on.
      for (const [path] of files) writtenUntracked.delete(assertFileAllowed(manifest, path));
      const replaced = (commit.remove ?? []).map(path => assertFileAllowed(manifest, path));
      // Measured before the write: the host waits only a moment for what belongs to its step.
      const remove = replaced.length
        ? await fitInStep(
            replaced,
            files.reduce((total, [, bytes]) => total + bytes.length, 0),
          ).catch(() => [])
        : [];
      if (files.length > 0) {
        await dataLayer.importAsset({
          content: new Map(
            files.map(([path, bytes]) => [assertFileAllowed(manifest, path), bytes]),
          ),
          basePath: '',
          assetPackageName: '',
          ...(remove.length > 0 ? { editFollows: true } : {}),
        });
      }
      // Before the scene changes, which close the undo step. One that fails only leaves a file.
      const { removed } = remove.length
        ? await dataLayer.removeReplaced({ filePaths: remove }).catch(() => ({ removed: [] }))
        : { removed: [] };
      if (commit.ecs && commit.ecs.length > 0) {
        applyEcs(commit.ecs);
        // A model file the commit stopped using and doesn't name in `remove` stays on disk, as
        // undo may point back at it. Don't delete one after this: it would get an undo step of
        // its own, and one undo would show a deleted model.
        await operations.dispatch();
      }
      return { removed };
    },
  };
}
