import type { Entity, IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';
import { getComponentEntityTree, Name as NameEngine, Transform as TransformEngine } from '@dcl/ecs';

import { markOwnWrite } from '../logic/own-writes';
import type { Operations } from '../sdk/operations';
import { EditorComponentNames } from '../sdk/components';
import { getLatestVersionName } from '../sdk/components/versioning/registry';
import { resolveActiveSceneComponent } from '../sdk/components/scene-metadata-version';
import type { RendererToolSurface } from '../renderer/types';
import type { ToolManifest } from './manifest';
import { onHistoryApplied } from './history';
import {
  assertComponentAllowed,
  assertFileAllowed,
  assertFileReadable,
  isFileAllowed,
  isFileReadable,
  normalizeScenePath,
  ToolPermissionError,
} from './manifest';
import type { EcsEdit, EntityRef, ToolCatalog, ToolCommit, ToolContext } from './types';

/** The slice of the data layer a tool context needs; every host has these methods. */
export type ToolDataLayer = {
  getFile(req: { path: string }): Promise<{ content: Uint8Array }>;
  getFilesSizes(req: { path: string; ignore: string[] }): Promise<{ files: { path: string }[] }>;
  importAsset(req: {
    content: Map<string, Uint8Array>;
    basePath: string;
    assetPackageName: string;
  }): Promise<unknown>;
  /** Housekeeping deletes; a host may skip them when an undo step could need the file. */
  removeFiles(req: { filePaths: string[] }): Promise<unknown>;
  /** Deletes files no undo step knows (written with `saveFile`), on every host. */
  discardFiles(req: { filePaths: string[] }): Promise<unknown>;
  /**
   * Deletes files inside the pending undo step, which keeps their bytes so an undo writes them
   * back. Resolves false, deleting nothing, on a host that cannot.
   */
  removeTracked(req: { filePaths: string[] }): Promise<boolean>;
  saveFile(req: { path: string; content: Uint8Array }): Promise<unknown>;
};

type AnyComponent = LastWriteWinElementSetComponentDefinition<any>;

const TRANSFORM = TransformEngine.componentName;
const GLTF_CONTAINER = 'core::GltfContainer';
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
  operations: Pick<Operations, 'addChild' | 'removeEntity' | 'dispatch'>;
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
    // What every entity the tool creates carries besides its own components.
    const own = new Set([
      ...manifest.permissions.components.map(resolveComponentName),
      NameEngine.componentName,
      EditorComponentNames.Nodes,
      EditorComponentNames.Selection,
    ]);
    for (const c of engine.componentsIter()) {
      if (c.has(entity) && !own.has(c.componentName)) return false;
    }
    return true;
  };

  /** The model files every entity points to now. */
  const modelPaths = () => {
    const Gltf = engine.getComponentOrNull(GLTF_CONTAINER) as AnyComponent | null;
    const paths = new Set<string>();
    if (!Gltf) return paths;
    for (const [, value] of engine.getEntitiesWith(Gltf)) {
      const src = normalizeScenePath((value as { src?: string }).src ?? '');
      if (src) paths.add(src);
    }
    return paths;
  };

  const validate = (commit: ToolCommit) => {
    for (const path of Object.keys(commit.files ?? {})) assertFileAllowed(manifest, path);
    const refs = new Set<string>();
    for (const edit of commit.ecs ?? []) {
      if (edit.op === 'createEntity') {
        if (refs.has(edit.ref)) throw new Error(`Duplicate entity ref "${edit.ref}"`);
        refs.add(edit.ref);
        for (const name of Object.keys(edit.components ?? {})) component(name);
        component(TRANSFORM);
      } else if (edit.op === 'put') {
        component(edit.component);
        if (isRef(edit.entity) && !refs.has(edit.entity.ref)) {
          throw new Error(`Unknown entity ref "${edit.entity.ref}"`);
        }
      } else if (edit.op === 'removeEntity') {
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

  return {
    manifest,
    surface,
    catalog,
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
      onChange(names, cb) {
        const watched = names.map(component);
        const systemName = `editor-tool:${manifest.id}:${Math.random().toString(36).slice(2)}`;
        let last = '';
        const signature = () =>
          watched
            .map(c =>
              Array.from(
                engine.getEntitiesWith(c),
                ([entity, value]) => `${entity}:${JSON.stringify(value)}`,
              ).join('|'),
            )
            .join('#');
        last = signature();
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
        return () => engine.removeSystem(systemName);
      },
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
      const before = modelPaths();
      const files = Object.entries(commit.files ?? {});
      // A file saved here is in the undo history from now on.
      for (const [path] of files) writtenUntracked.delete(assertFileAllowed(manifest, path));
      if (files.length > 0) {
        await dataLayer.importAsset({
          content: new Map(
            files.map(([path, bytes]) => [assertFileAllowed(manifest, path), bytes]),
          ),
          basePath: '',
          assetPackageName: '',
        });
      }
      if (commit.ecs && commit.ecs.length > 0) {
        applyEcs(commit.ecs);
        // A model file of the tool's that the commit stopped using goes in the same undo step,
        // which keeps its bytes: undo writes it back, redo deletes it again. Without this, every
        // edit would leave its old models behind for as long as an undo step might need them.
        const after = modelPaths();
        const dropped = [...before].filter(
          path => !after.has(path) && isFileAllowed(manifest, path),
        );
        if (dropped.length > 0) await dataLayer.removeTracked({ filePaths: dropped });
        await operations.dispatch();
      }
    },
  };
}
