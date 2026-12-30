import type { Scene } from '@dcl/schemas';
import type { IEngine, Transport } from '@dcl/ecs';

import { toSceneComponent } from '../data-layer/host/utils/component';
import { serializeEngine } from '../data-layer/host/utils/engine';
import type { EditorComponentsTypes } from './components';
import type { SdkContextValue } from './context';
import { createInspectorEngine } from './inspector-engine';
import { createOperations } from './operations';

type SceneValue = EditorComponentsTypes['Scene'];

/** Hands a message to the other engine. Engines also send empty ones, on every update. */
async function deliver(message: Uint8Array | Uint8Array[], to: Transport, engine: IEngine) {
  const parts = [message].flat().filter(part => part.byteLength);
  if (!parts.length) return;
  for (const part of parts) to.onmessage!(part);
  await engine.update(1);
}

/**
 * Test helper: an inspector engine whose scene has not loaded yet, and the data layer's engine that
 * has it. `load` links the two, so what the inspector writes is what the data layer would save.
 */
export async function createLinkedScene(
  scene: Partial<Scene>,
  sdkOverrides: Partial<SdkContextValue> = {},
) {
  const loaded = toSceneComponent(scene as Scene);
  const host = createInspectorEngine();
  host.components.Scene.createOrReplace(host.engine.RootEntity, loaded);
  await host.engine.update(1);

  const inspector = createInspectorEngine();
  const sdk = {
    ...inspector,
    operations: createOperations(inspector.engine),
    ...sdkOverrides,
  } as unknown as SdkContextValue;

  const inspectorSide: Transport = {
    filter: () => true,
    send: message => deliver(message, hostSide, host.engine),
  };
  const hostSide: Transport = {
    filter: () => true,
    send: message => deliver(message, inspectorSide, sdk.engine),
  };

  return {
    sdk,
    loaded,
    /** Loads the scene the way the data layer does: as a message, applied before this returns. */
    load: () => {
      const message = serializeEngine(host.engine);
      host.engine.addTransport(hostSide);
      sdk.engine.addTransport(inspectorSide);
      inspectorSide.onmessage!(message);
      void sdk.engine.update(1);
    },
    /** The Scene component as the data layer has it. */
    saved: () => host.components.Scene.getOrNull(host.engine.RootEntity) as SceneValue | null,
    /** Changes the scene from the data layer, as an undo does. */
    writeFromHost: async (value: SceneValue) => {
      host.components.Scene.createOrReplace(host.engine.RootEntity, value);
      await host.engine.update(1);
    },
    dispose: () => {
      sdk.dispose();
      host.dispose();
    },
  };
}
