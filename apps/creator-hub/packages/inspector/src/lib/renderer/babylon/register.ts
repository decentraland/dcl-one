import { initRenderer } from '../../babylon/setup/init';
import { SceneContext } from '../../babylon/decentraland/SceneContext';
import { getHardcodedLoadableScene } from '../../sdk/test-local-scene';
import type { AssetPack } from '../../logic/catalog';
import type { InspectorPreferences } from '../../logic/preferences/types';
import { connectReverseChannel } from '../reverse-channel';
import { registerRenderer } from '../plugin';
import { BabylonRenderer } from './BabylonRenderer';

/** Babylon renderer registration, kept out of controller.ts so orchestration has no compile-time Babylon dependency. */

const SCENE_URN =
  'urn:decentraland:entity:bafkreid44xhavttoz4nznidmyj3rjnrgdza7v6l7kd46xdmleor5lmsxfm1';

/** Raw Babylon handles for the scene-RPC server (screenshots, camera control), exposed via MountedRenderer.internals. */
export interface BabylonInternals {
  babylon: ReturnType<typeof initRenderer>;
  sceneContext: SceneContext;
}

export function asBabylonInternals(internals: unknown): BabylonInternals | null {
  if (internals && typeof internals === 'object' && 'sceneContext' in internals) {
    return internals as BabylonInternals;
  }
  return null;
}

/** Register the built-in Babylon renderer. Idempotent per id (registry dedupes). */
export function registerBabylonRenderer(
  catalog: AssetPack[],
  preferences: InspectorPreferences,
): void {
  registerRenderer({
    id: 'babylon',
    label: 'Babylon.js',
    mount: ({ canvas }) => {
      canvas.style.display = '';
      const babylon = initRenderer(canvas, preferences);
      const sceneContext = new SceneContext(
        babylon.engine,
        babylon.scene,
        getHardcodedLoadableScene(SCENE_URN, catalog),
      );
      sceneContext.rootNode.position.set(0, 0, 0);
      const adapter = new BabylonRenderer(sceneContext, babylon.editorCamera);
      const disconnect = connectReverseChannel(sceneContext);
      const internals: BabylonInternals = { babylon, sceneContext };
      return {
        renderer: adapter,
        engine: sceneContext.engine,
        internals,
        dispose: () => {
          disconnect();
          adapter.dispose();
          // Tear down the engine, scene and CRDT transport so the WebGL context and observers don't leak.
          babylon.dispose();
          sceneContext.dispose();
        },
      };
    },
  });
}
