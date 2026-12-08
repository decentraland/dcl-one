import type { IEngine } from '@dcl/ecs';

import { connectReverseChannel } from './reverse-channel';
import type { ReverseChannelTarget } from './reverse-channel';
import type { IRenderer } from './types';

/**
 * The open renderer-registration API.
 *
 * A renderer author implements {@link IRenderer} (see docs/authoring-a-renderer.md)
 * and registers it with {@link registerRenderer}. The inspector then offers it in
 * the renderer picker and mounts it like the built-in Babylon renderer, which is
 * itself registered through this same API, with no special casing.
 *
 * The dependency on a concrete engine (Babylon, Unity, Bevy, …) is entirely the
 * plugin's; the inspector core knows only this descriptor and {@link IRenderer}.
 */

export interface RendererMountContext {
  /**
   * The inspector's shared viewport canvas. An in-process renderer may render
   * into it directly, or create its own canvas inside `container` and leave
   * this one hidden. An out-of-process renderer typically ignores it and uses
   * an iframe in `container`.
   */
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  loadAsset(src: string): Promise<Uint8Array | null>;
  /**
   * Wire a renderer's reverse channel (pick/gizmo events) into the inspector's
   * ECS operations. Call this with the renderer's scene-engine surface so
   * viewport interactions become scene edits. Returns a disconnect fn — invoke
   * it in your `dispose`.
   */
  connectReverseChannel(target: ReverseChannelTarget): () => void;
}

export interface MountedRenderer {
  renderer: IRenderer;
  /**
   * The renderer's `@dcl/ecs` engine — the inspector connects it to the CRDT
   * stream so the scene state flows in. Every renderer drives its scene from
   * its own engine fed by CRDT (see the Babylon SceneContext).
   */
  engine: IEngine;
  dispose(): void;
  /**
   * Optional renderer-specific escape hatch for the inspector's own
   * integration needs (e.g. the built-in Babylon renderer exposes its raw
   * setup bundle here so the scene-RPC server can take screenshots). Opaque to
   * the registry; the consumer narrows it. Third-party renderers leave it unset.
   */
  internals?: unknown;
}

export interface RendererPlugin {
  id: string;
  label: string;
  mount(ctx: RendererMountContext): MountedRenderer | Promise<MountedRenderer>;
}

const registry = new Map<string, RendererPlugin>();

/**
 * Register a renderer. Fail-closed on id collision: registering a *different*
 * plugin under an id that's already taken **throws**, so a third-party renderer
 * can't silently clobber another. Re-registering the *same* plugin object (HMR)
 * is a no-op. Pass `{ override: true }` to intentionally replace.
 */
export function registerRenderer(
  plugin: RendererPlugin,
  options: { override?: boolean } = {},
): void {
  const existing = registry.get(plugin.id);
  if (existing && existing !== plugin && !options.override) {
    throw new Error(
      `registerRenderer: a different renderer is already registered as "${plugin.id}". ` +
        'Renderer ids must be unique (e.g. "my-org.my-renderer"); pass { override: true } to replace.',
    );
  }
  registry.set(plugin.id, plugin);
}

export function getRegisteredRenderers(): RendererPlugin[] {
  return [...registry.values()];
}

export function getRendererPlugin(id: string): RendererPlugin | undefined {
  return registry.get(id);
}

export type { ReverseChannelTarget };
export { connectReverseChannel };
