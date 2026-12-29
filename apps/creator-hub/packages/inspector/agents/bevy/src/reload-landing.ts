/**
 * Putting the player back on the spawn point once a reloaded scene has its ground.
 *
 * A Stop or a hot reload drops the scene and loads it again as a new instance. Until the
 * new instance's models load, the ground's colliders are gone: the avatar falls to the
 * engine's floor at 0 and stays there, under any terrain or floor the scene builds above
 * it. The engine's own landing (after a realm change or a teleport) waits for the models,
 * but a reload keeps the player in the world, so nothing lifts them back. So the agent sends
 * the player to the spawn point by a teleport, which holds them out of the world until the
 * scene stands; and in case they fell anyway, it waits for the models and does it again,
 * but only when they fell straight down from it, so a player who already walked off is left
 * alone.
 */

type Vec3 = { x: number; y: number; z: number };
type Command = (cmd: string, args: string[]) => Promise<string>;

/** Metres a parcel spans. */
const PARCEL_SIZE = 16;

/**
 * Send the player to the scene's spawn point at `spawn` (engine-world). A `/teleport` to its
 * parcel lands them on the scene's spawn point once the scene and its models are there. An
 * engine without it gets `/move_player_to`, which moves them at once.
 */
export async function placeOnSpawn(command: Command, spawn: Vec3): Promise<void> {
  const parcel = [Math.floor(spawn.x / PARCEL_SIZE), Math.floor(spawn.z / PARCEL_SIZE)];
  try {
    await command('teleport', parcel.map(String));
  } catch {
    await command('move_player_to', [String(spawn.x), String(spawn.y), String(spawn.z)]);
  }
}

/** `/scene_stats` lists `"gltfs loading"` among the reasons the scene is blocked. */
export function gltfsLoading(stats: string): boolean {
  const blocked = /status:\s*blocked\(([^)]*)\)/i.exec(stats);
  return blocked !== null && /"gltfs loading"/i.test(blocked[1]);
}

/** `/player_position`'s reply, `(x, y, z)`, or null when it isn't one. */
export function parsePlayerPosition(reply: string): Vec3 | null {
  const match = /\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/.exec(reply);
  if (!match) return null;
  const [x, y, z] = match.slice(1, 4).map(Number);
  return [x, y, z].every(Number.isFinite) ? { x, y, z } : null;
}

/** How far, in metres, a fallen player may be from under the spawn point and still be moved. */
const FELL_RADIUS = 2;
/** How far, in metres, under the spawn point a player must be to count as fallen. */
const FELL_DEPTH = 1;

/** Whether the player is under the spawn point: they fell while the ground was missing. */
export function fellFromSpawn(player: Vec3, spawn: Vec3): boolean {
  return (
    Math.hypot(player.x - spawn.x, player.z - spawn.z) <= FELL_RADIUS &&
    player.y < spawn.y - FELL_DEPTH
  );
}

export type LandingTiming = {
  /** Between two `/scene_stats` reads. */
  pollMs: number;
  /** Reads in a row without models loading before the ground counts as there. */
  settledPolls: number;
  /** The longest wait; a scene still loading after it is left as it is. */
  timeoutMs: number;
};

export const LANDING_TIMING: LandingTiming = { pollMs: 250, settledPolls: 4, timeoutMs: 30_000 };

/**
 * Wait until the reloaded scene has loaded its models, then move the player to `spawn` if
 * they fell from it. Resolves whether it moved them. The scene creates some models only
 * once its code runs, so loading can stop and start again: it counts as done after
 * `settledPolls` reads in a row without it.
 */
export async function landAfterReload(
  command: Command,
  spawn: Vec3,
  timing: LandingTiming = LANDING_TIMING,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<boolean> {
  let quiet = 0;
  for (let waited = 0; quiet < timing.settledPolls; waited += timing.pollMs) {
    if (waited >= timing.timeoutMs) return false;
    await sleep(timing.pollMs);
    let stats = '';
    try {
      stats = await command('scene_stats', []);
    } catch {
      // The new instance may not be pinned yet: keep reading.
      quiet = 0;
      continue;
    }
    if (/unknown command/i.test(stats)) return false;
    quiet = gltfsLoading(stats) || !/status:/i.test(stats) ? 0 : quiet + 1;
  }
  const player = parsePlayerPosition(await command('player_position', []).catch(() => ''));
  if (!player || !fellFromSpawn(player, spawn)) return false;
  await placeOnSpawn(command, spawn);
  return true;
}
