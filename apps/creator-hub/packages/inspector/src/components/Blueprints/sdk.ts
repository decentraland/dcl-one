import type { DataLayerRpcClient } from '../../lib/data-layer/types';
import { getSceneClient } from '../../lib/rpc/scene';
import { EditorComponentNames } from '../../lib/sdk/components';

/**
 * Whether what saves the scene, which can be the scene's own older SDK, keeps the link between a
 * copy and its blueprint. One that can't tell predates the link.
 */
export async function canKeepBlueprints(
  dataLayer: Pick<DataLayerRpcClient, 'getComponentNames'>,
): Promise<boolean> {
  try {
    const { names } = await dataLayer.getComponentNames({});
    return names.includes(EditorComponentNames.BlueprintInstance);
  } catch {
    return false;
  }
}

/** Updates the scene's SDK. Returns null when it already had the latest one. */
export async function updateSdk(): Promise<string | null> {
  const client = getSceneClient();
  if (!client) throw new Error('The scene has no host that can update its SDK');
  const { version: before } = await client.getSdkVersion();
  const { ok } = await client.updateSdk();
  const { version } = await client.getSdkVersion();
  if (!ok || !version) throw new Error('The SDK was not updated');
  return version === before ? null : version;
}
