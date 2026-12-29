import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CONSOLE_SCENE_LOGS } from '/shared/types/ipc';

const mocks = vi.hoisted(() => ({ window: undefined as unknown }));

vi.mock('../src/mainWindow', () => ({ MAIN_WINDOW_ID: 'main' }));
vi.mock('../src/modules/window', () => ({
  createWindow: vi.fn(),
  focusWindow: vi.fn(),
  getWindow: () => mocks.window,
}));

import { getSceneLogs, pushSceneLogs } from '../src/modules/console-window';

describe('scene logs of the console window', () => {
  beforeEach(() => {
    mocks.window = undefined;
    pushSceneLogs({ logs: [], newRun: true });
  });

  it('should keep the lines of the current run for a window that opens later', () => {
    pushSceneLogs({ logs: ['old'], newRun: true });
    pushSceneLogs({ logs: ['a'], newRun: true });
    pushSceneLogs({ logs: ['b'], newRun: false });
    expect(getSceneLogs()).toEqual(['a', 'b']);
  });

  it('should keep only the newest lines of a long run', () => {
    pushSceneLogs({ logs: Array.from({ length: 1500 }, (_, i) => `${i}`), newRun: false });
    expect(getSceneLogs()).toHaveLength(1000);
    expect(getSceneLogs().at(-1)).toBe('1499');
  });

  it('should relay new lines to an open window', () => {
    const send = vi.fn();
    mocks.window = { isDestroyed: () => false, webContents: { send } };
    const output = { logs: ['a'], newRun: false };
    pushSceneLogs(output);
    expect(send).toHaveBeenCalledWith(CONSOLE_SCENE_LOGS, output);
  });
});
