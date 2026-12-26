import { createSceneFiles } from './scene-files';

/** An engine that reads the list when it is asked, and answers when told to. */
function openEngine() {
  const disk: string[] = [];
  const answers: (() => void)[] = [];
  const send = vi.fn(
    () =>
      new Promise<string>(resolve => {
        const read = JSON.stringify(disk);
        answers.push(() => resolve(read));
      }),
  );
  const answer = async () => {
    answers.shift()?.();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { disk, send, answer, getFiles: createSceneFiles(send) };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('createSceneFiles', () => {
  it('should ask once for all who ask together', async () => {
    const { disk, send, answer, getFiles } = openEngine();
    disk.push('Assets/A.glb');
    const all = Promise.all([getFiles(), getFiles(), getFiles()]);
    await settle();
    await answer();
    expect(await all).toEqual(Array(3).fill(new Set(['assets/a.glb'])));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('should not answer with a list read before it was asked', async () => {
    const { disk, send, answer, getFiles } = openEngine();
    const first = getFiles();
    await settle();
    disk.push('late.glb');
    const second = getFiles();
    const third = getFiles();
    await answer();
    await answer();
    expect((await first)?.has('late.glb')).toBe(false);
    expect((await second)?.has('late.glb')).toBe(true);
    expect((await third)?.has('late.glb')).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('should ask again after a request that failed', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('no scene')).mockResolvedValue('["a"]');
    const getFiles = createSceneFiles(send);
    const first = getFiles();
    await expect(first).rejects.toThrow('no scene');
    expect(await getFiles()).toEqual(new Set(['a']));
  });

  it('should answer null for what is not a list', async () => {
    expect(await createSceneFiles(async () => 'nothing')()).toBeNull();
    expect(await createSceneFiles(async () => '{}')()).toBeNull();
  });
});
