import { isPinnedSceneGone } from '@dcl/inspector-bevy-protocol';

type Command = (cmd: string, args: string[]) => Promise<string>;

/**
 * Pin the scene with `hash` and check that the pin holds. Right after a reload the engine can
 * still match the instance it is about to drop: `/set_scene` succeeds, and the pin is stale a
 * frame later. `/scene_stats`, answered on a later frame, tells.
 */
export async function pinScene(command: Command, hash: string): Promise<boolean> {
  try {
    const reply = await command('set_scene', [hash]);
    if (/could not find|not found|no longer exists/i.test(reply)) return false;
  } catch {
    return false;
  }
  try {
    return !isPinnedSceneGone(await command('scene_stats', []));
  } catch (error) {
    return !isPinnedSceneGone(error);
  }
}

export interface RepinOptions {
  command: Command;
  hash: string;
  /** False once something else took over pinning the scene. */
  isCurrent: () => boolean;
  sleep: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}

/** Try to pin the live instance until it is there. `superseded`: `isCurrent` turned false. */
export async function repinScene(
  options: RepinOptions,
): Promise<'pinned' | 'failed' | 'superseded'> {
  const { command, hash, isCurrent, sleep, attempts = 40, intervalMs = 500 } = options;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(intervalMs);
    if (!isCurrent()) return 'superseded';
    if (await pinScene(command, hash)) return isCurrent() ? 'pinned' : 'superseded';
  }
  return 'failed';
}
