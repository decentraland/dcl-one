import type React from 'react';
import type { Entity } from '@dcl/ecs';

import type { GroundProvider } from '../logic/ground';
import type { RendererToolSurface, Unsubscribe } from '../renderer/types';
import type { ToolManifest } from './manifest';

/**
 * The editor-tools contract. A tool talks to the editor only through {@link ToolContext}:
 * async, plain data in and out, no live engine/Redux/renderer objects. That is what lets a
 * built-in tool become a sandboxed plugin later. See
 * `docs/adr/2026-12-07-creator-hub-editor-tools.md`.
 */

export type Coords = { x: number; y: number };

/** An entity created earlier in the same commit, by its `ref`. */
export type EntityRef = Entity | { ref: string };

export type EcsEdit =
  | {
      op: 'createEntity';
      /** Name later edits in the same commit use to point at this entity. */
      ref: string;
      name: string;
      /** Defaults to the scene root. */
      parent?: EntityRef;
      /** Initial component values by component name; a Transform here keeps `parent`. */
      components?: Record<string, unknown>;
    }
  | { op: 'put'; entity: EntityRef; component: string; value: unknown }
  | { op: 'removeEntity'; entity: Entity };

export type ToolCommit = {
  /** Scene-relative path → new content. All files land in one undoable write. */
  files?: Record<string, Uint8Array>;
  ecs?: EcsEdit[];
  /**
   * Files that `ecs` stops using, deleted in the same undo step: undoing it brings them back.
   * Name only files nothing in the scene uses once `ecs` is applied.
   */
  remove?: string[];
};

/** `removed`: the files of `remove` deleted. Ones the undo step could not hold stay on disk. */
export type ToolCommitResult = { removed: string[] };

/** An asset-pack model a tool may offer, e.g. a tree for a scatter brush. */
export type ToolCatalogModel = {
  id: string;
  name: string;
  category: string;
  /** Picture of it, a URL the editor can load. */
  thumbnail: string;
};

export interface ToolCatalog {
  /** Models of a category (e.g. `nature`) with no behaviour: plain models, not smart items. */
  models(category: string): Promise<ToolCatalogModel[]>;
  /**
   * Copy a model's files into the scene where a catalog drop puts them and return the
   * model's scene path. A file write outside the tool's own commit, like a catalog drop.
   */
  importModel(id: string): Promise<string>;
}

export type ToolSceneEntry<T = unknown> = { entity: Entity; value: T };

export interface ToolContext {
  readonly manifest: ToolManifest;
  readonly scene: {
    /** The scene's parcels; `base` is the parcel at the scene origin. */
    layout(): Promise<{ base: Coords; parcels: Coords[] }>;
    /** Every entity with the component and its value (a copy). */
    query<T = unknown>(component: string): Promise<ToolSceneEntry<T>[]>;
    get<T = unknown>(entity: Entity, component: string): Promise<T | null>;
    /** Called after any change to the named components, from the tool or not (undo, redo, panels). */
    onChange(components: string[], cb: () => void): Unsubscribe;
    /** Called after every undo or redo, even one that changed only files and no component. */
    onHistory(cb: () => void): Unsubscribe;
  };
  readonly files: {
    /** A file's bytes, or null when it doesn't exist. Reads also `readFiles` paths. */
    read(path: string): Promise<Uint8Array | null>;
    /** Paths of the files under a folder that the tool may read. */
    list(folder: string): Promise<string[]>;
    /**
     * Write files outside the undo history: a live preview a viewport loads from the
     * scene folder (see `RendererToolSurface.preview`). The tool deletes them when done.
     */
    writeUntracked(files: Record<string, Uint8Array>): Promise<void>;
    /** Delete files outside the undo history (housekeeping such as orphaned outputs). */
    removeUntracked(paths: string[]): Promise<void>;
  };
  /**
   * The asset packs' still models, with the `catalog` permission (null without it): what a
   * tool can offer to place, and a way to copy one into the scene.
   */
  readonly catalog: ToolCatalog | null;
  /**
   * The ground every tool gives the editor, with the `ground` permission (null without it).
   * It answers at once, since a tool asks for each move of the pointer.
   */
  readonly ground: Required<GroundProvider> | null;
  /**
   * The entities the editor has selected, in the order they were picked, with the `selection`
   * permission (null without it).
   */
  readonly selection: {
    get(): Entity[];
    set(entities: Entity[]): Promise<void>;
    onChange(cb: () => void): Unsubscribe;
  } | null;
  /** Write and delete files and apply ECS edits as one undo step. */
  commit(commit: ToolCommit): Promise<ToolCommitResult>;
  /** The viewport's tool pieces, or null when the active viewport can't host tools. */
  readonly surface: RendererToolSurface | null;
}

/**
 * A running tool. Its state and actions are plain data, so its panel can live anywhere
 * (today in the editor's React tree, later in a sandboxed iframe).
 */
export interface ToolSession<State = unknown, Action = unknown> {
  getState(): State;
  onStateChange(cb: (state: State) => void): Unsubscribe;
  perform(action: Action): Promise<void>;
  /** Settles once the edits already made are saved; an undo or redo waits for it. */
  settled?(): Promise<unknown>;
  /**
   * Stop taking input at once. Work the creator already did (a stroke, a queued save) still
   * finishes: the promise, if any, settles once it has.
   */
  dispose(): void | Promise<void>;
}

/**
 * Ground a tool gives the editor to place items on: dropped items land on it, and a free
 * drag carries them along it. It reads the tool's saved data, whether or not the tool is open.
 */
export interface ToolGround extends GroundProvider {
  dispose(): void;
}

export type ToolPanelProps<State = any, Action = any> = {
  state: State;
  perform(action: Action): Promise<void>;
};

export interface EditorTool<State = any, Action = any> {
  manifest: ToolManifest;
  label: string;
  icon: React.ComponentType<{ size?: number }>;
  /** Shown only when the host lists the tool in `experimentalTools` (Creator Hub's Experimental settings). */
  experimental?: boolean;
  /**
   * Whether it also works in an open level, which has no parcels, so `scene.layout` rejects.
   * An undo there leaves the files that the tool added, so an edit has to write new ones.
   */
  worksInLevels?: boolean;
  activate(ctx: ToolContext): Promise<ToolSession<State, Action>>;
  /** A way in from a selected entity's model: a button that opens the tool on that entity. */
  editModel?: {
    label: string;
    applies(src: string): boolean;
    action(entity: Entity): Action;
  };
  /**
   * Hands the viewport back to the editor's own selection and gizmos while the tool stays open.
   * A gizmo button starts it, and until the tool takes the viewport again (`active`), selecting
   * an entity doesn't close the tool.
   */
  arrange?: {
    start: Action;
    active(state: State): boolean;
  };
  /** Ground for placing items, from a context with no viewport surface. */
  ground?(ctx: ToolContext): ToolGround;
  /** Controls in the side panel. A tool has a `Panel`, an `Overlay`, or both. */
  Panel?: React.ComponentType<ToolPanelProps<State, Action>>;
  /**
   * Controls drawn over the viewport. A tool that has them shows them instead of its
   * `Panel`, and the side panel stays closed while it runs.
   */
  Overlay?: React.ComponentType<ToolPanelProps<State, Action>>;
}
