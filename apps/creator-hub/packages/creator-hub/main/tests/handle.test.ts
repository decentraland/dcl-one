import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  captureException: vi.fn(),
  logInfo: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: mocks.ipcHandle } }));
vi.mock('electron-log', () => ({ default: { info: mocks.logInfo, error: vi.fn() } }));
vi.mock('@sentry/electron/main', () => ({ captureException: mocks.captureException }));
vi.mock('../src/modules/bin', () => ({ StreamError: class StreamError extends Error {} }));

import { handle } from '../src/modules/handle';

async function invokeFailing(error: Error) {
  handle('bin.install', async () => {
    throw error;
  });
  const listener = mocks.ipcHandle.mock.calls[0][1];
  return listener({});
}

describe('handle', () => {
  beforeEach(() => {
    mocks.ipcHandle.mockReset();
    mocks.captureException.mockReset();
    mocks.logInfo.mockReset();
  });

  describe('when the scene played in the editor pushes its console lines', () => {
    it('should pass them on without writing to the log', async () => {
      const push = vi.fn();
      handle('console.pushSceneLogs', async (_event, output) => push(output));
      const output = { logs: ['[Scene] tick'], newRun: false };
      await mocks.ipcHandle.mock.calls[0][1]({}, output);
      expect(push).toHaveBeenCalledWith(output);
      expect(mocks.logInfo).not.toHaveBeenCalled();
    });
  });

  describe('when a scene is compared with what is live', () => {
    it('should not write its list of files to the log', async () => {
      handle('publishDiff.compare', async () => 'same');
      const version = { content: [{ file: 'a.glb', hash: 'bafy' }] };
      const result = await mocks.ipcHandle.mock.calls[0][1]({}, '/plaza', version);
      expect(result).toEqual({ success: true, value: 'same' });
      expect(mocks.logInfo).not.toHaveBeenCalled();
    });
  });

  describe('when the handler rejects with an AbortError', () => {
    it('should return the error to the renderer without reporting it to Sentry', async () => {
      const result = await invokeFailing(new DOMException('aborted', 'AbortError'));
      expect(result).toEqual({ success: false, error: { message: 'aborted', name: 'AbortError' } });
      expect(mocks.captureException).not.toHaveBeenCalled();
    });
  });

  describe('when the handler rejects with any other error', () => {
    it('should return the error to the renderer and report it to Sentry', async () => {
      const result = await invokeFailing(new Error('boom'));
      expect(result).toEqual({ success: false, error: { message: 'boom', name: 'Error' } });
      expect(mocks.captureException).toHaveBeenCalledTimes(1);
    });
  });
});
