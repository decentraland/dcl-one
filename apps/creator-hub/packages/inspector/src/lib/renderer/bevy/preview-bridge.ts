import type { Emitter } from '../../utils/emitter';
import type { Entity, TransformType } from '@dcl/ecs';

import type { RendererEvents } from '../types';
import type { EngineWindow } from './console';
import { consoleCommand } from './console';

/**
 * Live gizmo-drag preview: each `previewTransforms` frame is sent to the engine as
 * `set_component <entity> Transform`. The CRDT write happens once, on drag-end `gizmoCommit`.
 * `set_component` replaces the whole Transform, so each preview carries the full value.
 */

export interface PreviewBridgeOptions {
  events: Emitter<RendererEvents>;
  engineWindow: EngineWindow;
  send?: (cmd: string, args: string[]) => Promise<string>;
  onError?: (context: string, error: unknown) => void;
}

/** Serializes a merged Transform in the same shape the forward-edit bridge sends. */
function transformJson(t: RendererEvents['previewTransforms']['transforms'][number]): string {
  const value: Partial<TransformType> = {
    position: t.position,
    rotation: t.rotation,
    scale: t.scale,
    ...(t.parent !== undefined ? { parent: t.parent } : {}),
  };
  return JSON.stringify(value);
}

export function createPreviewBridge(options: PreviewBridgeOptions): () => void {
  const { events, engineWindow } = options;
  const send =
    options.send ?? ((cmd: string, args: string[]) => consoleCommand(engineWindow, cmd, args));
  const onError =
    options.onError ??
    ((ctx: string, error: unknown) => {
      console.warn(`[bevy] gizmo preview failed (${ctx}):`, error);
    });

  const onPreview = ({ transforms }: RendererEvents['previewTransforms']) => {
    for (const t of transforms) {
      const entity = t.entity as Entity as number;
      void send('set_component', [String(entity), 'Transform', transformJson(t)]).catch(error =>
        onError(`set_component ${entity} Transform`, error),
      );
    }
  };

  events.on('previewTransforms', onPreview);
  return () => events.off('previewTransforms', onPreview);
}
