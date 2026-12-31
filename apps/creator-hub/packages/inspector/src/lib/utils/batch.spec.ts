import { createBatch } from './batch';

describe('createBatch', () => {
  it('should run once for all that ask together, before anything else can', async () => {
    const order: string[] = [];
    const batch = createBatch(() => order.push('task'));
    setTimeout(() => order.push('timer'), 0);
    batch.ask();
    batch.ask();
    order.push('changes');
    await new Promise(resolve => setTimeout(resolve, 1));
    expect(order).toEqual(['changes', 'task', 'timer']);
  });

  it('should run again for a later ask', async () => {
    const task = vi.fn();
    const batch = createBatch(task);
    batch.ask();
    await Promise.resolve();
    batch.ask();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('should run at once when settled, and not a second time', async () => {
    const task = vi.fn();
    const batch = createBatch(task);
    batch.settle();
    expect(task).not.toHaveBeenCalled();
    batch.ask();
    batch.settle();
    expect(task).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('should not run once disposed', async () => {
    const task = vi.fn();
    const batch = createBatch(task);
    batch.ask();
    batch.dispose();
    batch.ask();
    await Promise.resolve();
    batch.settle();
    expect(task).not.toHaveBeenCalled();
  });
});
