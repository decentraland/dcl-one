import { getConfig } from '../../lib/logic/config';
import { isSdkTooOld } from '../../lib/sdk/operations/add-asset/compatibility';
import { getSdkRequirement } from '../../lib/sdk/operations/add-asset/scene-sdk';

/** The first `@dcl/sdk` that keeps the link between a copy and its blueprint. */
export const MIN_SDK_VERSION = '7.36.0';

/**
 * Whether the scene's own SDK, which saves the scene when it runs the editor's server, would drop
 * the link of a new copy.
 */
export async function isSceneSdkTooOld(): Promise<boolean> {
  if (!getConfig().dataLayerRpcWsUrl) return false;
  return isSdkTooOld(await getSdkRequirement(MIN_SDK_VERSION));
}
