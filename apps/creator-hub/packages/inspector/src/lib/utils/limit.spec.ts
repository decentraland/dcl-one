import { createLimit } from './limit';

describe('createLimit', () => {
  it('should run no more than that at once, in the order they came', async () => {
    const limit = createLimit(2);
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const all = [0, 1, 2, 3].map(i =>
      limit(async () => {
        started.push(i);
        await new Promise<void>(resolve => finish.push(resolve));
        return i;
      }),
    );
    expect(started).toEqual([0, 1]);
    finish[0]();
    await all[0];
    expect(started).toEqual([0, 1, 2]);
    finish[1]();
    finish[2]();
    await all[2];
    finish[3]();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3]);
  });

  it('should go on after one that fails', async () => {
    const limit = createLimit(1);
    const failed = limit(() => Promise.reject(new Error('no')));
    const next = limit(async () => 'yes');
    await expect(failed).rejects.toThrow('no');
    expect(await next).toBe('yes');
  });
});
