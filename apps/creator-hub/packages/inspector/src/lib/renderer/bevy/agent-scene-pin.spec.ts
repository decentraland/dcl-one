import { pinScene, repinScene } from '../../../../agents/bevy/src/scene-pin';

const GONE = 'active inspection scene no longer exists; use /set_scene to update';
const noSleep = () => Promise.resolve();

/** A console whose `set_scene` and `scene_stats` replies come from each list in turn. */
function fakeConsole(replies: {
  set_scene: Array<string | Error>;
  scene_stats: Array<string | Error>;
}) {
  const calls: string[] = [];
  const read = { set_scene: 0, scene_stats: 0 };
  const command = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    const key = cmd as keyof typeof replies;
    const reply = replies[key][Math.min(read[key]++, replies[key].length - 1)];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { command, calls };
}

describe('pinScene', () => {
  it('should be pinned when the engine answers for the pinned instance', async () => {
    const { command, calls } = fakeConsole({ set_scene: ['ok'], scene_stats: ['status: running'] });
    expect(await pinScene(command, 'hash')).toBe(true);
    expect(calls).toEqual(['set_scene hash', 'scene_stats']);
  });

  it('should not be pinned when the instance it matched was about to go', async () => {
    const { command } = fakeConsole({ set_scene: ['ok'], scene_stats: [new Error(GONE)] });
    expect(await pinScene(command, 'hash')).toBe(false);
  });

  it('should not be pinned while no instance matches', async () => {
    const { command } = fakeConsole({
      set_scene: [new Error("no scene matching 'hash'")],
      scene_stats: ['status: running'],
    });
    expect(await pinScene(command, 'hash')).toBe(false);
  });

  it('should be pinned on an engine that has no scene_stats', async () => {
    const { command } = fakeConsole({
      set_scene: ['ok'],
      scene_stats: [new Error('unknown command')],
    });
    expect(await pinScene(command, 'hash')).toBe(true);
  });
});

describe('repinScene', () => {
  const base = { hash: 'hash', sleep: noSleep, isCurrent: () => true };

  it('should keep trying until the live instance holds the pin', async () => {
    const { command, calls } = fakeConsole({
      set_scene: [new Error('no scene matching'), 'ok', 'ok'],
      scene_stats: [new Error(GONE), 'status: running'],
    });
    expect(await repinScene({ ...base, command })).toBe('pinned');
    expect(calls.filter(c => c === 'set_scene hash')).toHaveLength(3);
  });

  it('should give up after its attempts', async () => {
    const { command, calls } = fakeConsole({ set_scene: [new Error('none')], scene_stats: [''] });
    expect(await repinScene({ ...base, command, attempts: 4 })).toBe('failed');
    expect(calls).toHaveLength(4);
  });

  it('should stop once a reload took over', async () => {
    const { command } = fakeConsole({ set_scene: [new Error('none')], scene_stats: [''] });
    let asked = 0;
    const isCurrent = () => ++asked < 3;
    expect(await repinScene({ ...base, command, isCurrent })).toBe('superseded');
  });
});
