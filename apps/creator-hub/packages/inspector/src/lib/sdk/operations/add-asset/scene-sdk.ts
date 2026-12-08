import { getSceneClient } from '../../../rpc/scene';
import { isSdkTooOld, type SdkRequirement } from './compatibility';

/**
 * Pairs the asset's `minSdkVersion` with the scene's SDK, asked from the host. No request without
 * a requirement; with no host or no answer, `installed` stays unknown and the asset passes.
 */
export async function getSdkRequirement(
  minSdkVersion: string | undefined,
): Promise<SdkRequirement> {
  if (!minSdkVersion) return {};
  const client = getSceneClient();
  if (!client) return { required: minSdkVersion };
  try {
    const { version } = await client.getSdkVersion();
    return { required: minSdkVersion, installed: version };
  } catch (error) {
    console.warn('Failed to read the SDK version of the scene:', error);
    return { required: minSdkVersion };
  }
}

export function canUpdateSceneSdk(): boolean {
  return !!getSceneClient();
}

/** Updates the scene's SDK via the host; true only if the result satisfies `minSdkVersion`. */
export async function updateSceneSdk(minSdkVersion: string): Promise<boolean> {
  const client = getSceneClient();
  if (!client) return false;
  try {
    const { ok } = await client.updateSdk();
    if (!ok) return false;
    const requirement = await getSdkRequirement(minSdkVersion);
    return !!requirement.installed && !isSdkTooOld(requirement);
  } catch (error) {
    console.warn('Failed to update the SDK of the scene:', error);
    return false;
  }
}
