import { getSceneClient } from '../rpc/scene';

/**
 * One-time hints the user has closed. Inside Creator Hub they live in the app's settings, per
 * user: the inspector iframe's origin changes each launch, so its localStorage starts empty.
 * The standalone inspector, and a Creator Hub too old to answer, keep them in localStorage.
 */

const LOCAL_KEY = 'dcl.dismissedHints';

function readLocal(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeLocal(id: string): void {
  try {
    const ids = readLocal();
    if (!ids.includes(id)) localStorage.setItem(LOCAL_KEY, JSON.stringify([...ids, id]));
  } catch {
    // Private storage: the hint shows again next time.
  }
}

export async function isHintDismissed(id: string): Promise<boolean> {
  if (readLocal().includes(id)) return true;
  const client = getSceneClient();
  if (!client) return false;
  try {
    const { ids } = await client.getDismissedHints();
    return Array.isArray(ids) && ids.includes(id);
  } catch {
    return false;
  }
}

export async function dismissHint(id: string): Promise<void> {
  writeLocal(id);
  const client = getSceneClient();
  if (!client) return;
  try {
    await client.dismissHint(id);
  } catch {
    // An older host: localStorage keeps it for this launch.
  }
}
