import type { SdkContextValue } from '../sdk/context';
import { addGround } from '../logic/ground';
import { getConfig } from '../logic/config';
import { dataLayerFor } from './active';
import { createToolContext } from './context';
import { getEditorTools, getEnabledEditorTools } from './registry';

/**
 * Give the editor the ground of every tool that has one, for as long as the scene is open.
 * Once any tool is on, that includes the ones turned off: the scene shows their ground all the
 * same, and a block drawn on it must not end up below. Returns the function that takes it away.
 */
export function connectToolGrounds(sdk: SdkContextValue): () => void {
  const removers: Array<() => void> = [];
  const inUse = getEnabledEditorTools(getConfig().experimentalTools).length > 0;
  for (const tool of inUse ? getEditorTools() : []) {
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
