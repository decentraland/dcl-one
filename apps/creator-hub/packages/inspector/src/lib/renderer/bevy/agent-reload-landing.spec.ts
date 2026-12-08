import {
  fellFromSpawn,
  gltfsLoading,
  landAfterReload,
  parsePlayerPosition,
  placeOnSpawn,
} from '../../../../agents/bevy/src/reload-landing';

const spawn = { x: 5, y: 10.3, z: 23 };
const timing = { pollMs: 10, settledPolls: 2, timeoutMs: 200 };
const noSleep = () => Promise.resolve();

/** A console that answers `/scene_stats` from `stats` in turn and records every other call. */
function fakeConsole(stats: string[], player = '(5.2, 0, 23.1)') {
  const calls: string[] = [];
  let read = 0;
  const command = async (cmd: string, args: string[]) => {
    if (cmd === 'scene_stats') return stats[Math.min(read++, stats.length - 1)];
    calls.push([cmd, ...args].join(' '));
    return cmd === 'player_position' ? player : 'ok';
  };
  return { command, calls };
}

const LOADING = 'status: blocked({"frozen", "gltfs loading"})';
const FROZEN = 'status: blocked({"frozen"})';

describe('gltfsLoading', () => {
  it('should read the models loading among the blocked reasons', () => {
    expect(gltfsLoading(LOADING)).toBe(true);
    expect(gltfsLoading('status: blocked({"gltfs loading"})')).toBe(true);
  });

  it('should be false for a frozen or running scene', () => {
    expect(gltfsLoading(FROZEN)).toBe(false);
    expect(gltfsLoading('status: running')).toBe(false);
  });
});

describe('parsePlayerPosition', () => {
  it('should read the reply of /player_position', () => {
    expect(parsePlayerPosition('(5.766807, 0, 23.394194)')).toEqual({
      x: 5.766807,
      y: 0,
      z: 23.394194,
    });
  });

  it('should be null for anything else', () => {
    expect(parsePlayerPosition('no player')).toBeNull();
  });
});

describe('fellFromSpawn', () => {
  it('should be true for a player under the spawn point', () => {
    expect(fellFromSpawn({ x: 5.5, y: 0, z: 23.5 }, spawn)).toBe(true);
  });

  it('should be false for a player standing on it', () => {
    expect(fellFromSpawn({ x: 5, y: 10.3, z: 23 }, spawn)).toBe(false);
  });

  it('should be false for a player who walked away', () => {
    expect(fellFromSpawn({ x: 20, y: 0, z: 23 }, spawn)).toBe(false);
  });
});

describe('landAfterReload', () => {
  describe('when the player fell while the models loaded', () => {
    it('should move them to the spawn point once loading has stopped', async () => {
      const { command, calls } = fakeConsole([LOADING, LOADING, FROZEN, FROZEN]);
      await expect(landAfterReload(command, spawn, timing, noSleep)).resolves.toBe(true);
      expect(calls).toEqual(['player_position', 'teleport 0 1']);
    });

    it('should wait through a pause between two loads', async () => {
      const { command, calls } = fakeConsole([LOADING, FROZEN, LOADING, LOADING, FROZEN, FROZEN]);
      await landAfterReload(command, spawn, timing, noSleep);
      expect(calls).toEqual(['player_position', 'teleport 0 1']);
    });
  });

  describe('when the player did not fall', () => {
    it('should leave them where they are', async () => {
      const { command, calls } = fakeConsole([FROZEN], '(5, 10.3, 23)');
      await expect(landAfterReload(command, spawn, timing, noSleep)).resolves.toBe(false);
      expect(calls).toEqual(['player_position']);
    });
  });

  describe('when the models never finish loading', () => {
    it('should give up without moving the player', async () => {
      const { command, calls } = fakeConsole([LOADING]);
      await expect(landAfterReload(command, spawn, timing, noSleep)).resolves.toBe(false);
      expect(calls).toEqual([]);
    });
  });
});

describe('placeOnSpawn', () => {
  it("should teleport to the spawn point's parcel, which lands once the scene stands", async () => {
    const calls: string[] = [];
    await placeOnSpawn(
      async (cmd, args) => {
        calls.push([cmd, ...args].join(' '));
        return 'ok';
      },
      { x: -3, y: 2, z: 40 },
    );
    expect(calls).toEqual(['teleport -1 2']);
  });

  it('should move the player directly on an engine without the teleport command', async () => {
    const calls: string[] = [];
    await placeOnSpawn(async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'teleport') throw new Error('Command not recognized: `/teleport`');
      return 'ok';
    }, spawn);
    expect(calls).toEqual(['teleport 0 1', 'move_player_to 5 10.3 23']);
  });
});
