import type { SdkContextValue } from '../sdk/context';
import { addGround } from '../logic/ground';
import { getConfig } from '../logic/config';
import { dataLayerFor } from './active';
import { createToolContext } from './context';
import { getEnabledEditorTools } from './registry';

/**
 * Give the editor the ground of every enabled tool that has one, for as long as the scene is
 * open. Returns the function that takes it away again.
 */
export function connectToolGrounds(sdk: SdkContextValue): () => void {
  const removers: Array<() => void> = [];
  for (const tool of getEnabledEditorTools(getConfig().experimentalTools)) {
    if (!tool.ground) continue;
    const ground = tool.ground(
      createToolContext({
        manifest: tool.manifest,
        engine: sdk.engine,
        operations: sdk.operations,
        dataLayer: dataLayerFor(),
        surface: null,
      }),
    );
    const remove = addGround(ground);
    removers.push(() => {
      remove();
      ground.dispose();
    });
  }
  return () => {
    for (const remove of removers) remove();
  };
}
