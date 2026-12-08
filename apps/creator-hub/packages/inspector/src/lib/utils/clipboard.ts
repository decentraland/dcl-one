import { getSceneClient } from '../rpc/scene';

// Inside Creator Hub the host copies: Electron denies navigator.clipboard to the inspector iframe.
export async function copyToClipboard(text: string): Promise<void> {
  const sceneClient = getSceneClient();
  if (sceneClient) {
    await sceneClient.copyToClipboard(text);
  } else {
    await navigator.clipboard.writeText(text);
  }
}
