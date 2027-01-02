import type { MockedClass, MockedObject } from 'vitest';
import { beforeEach, expect, test, vi } from 'vitest';
import { BrowserWindow } from 'electron';

import { MAIN_WINDOW_MIN_WIDTH, restoreOrCreateMainWindow } from '../src/mainWindow';
import { destroyAllWindows } from '../src/modules/window';

const mocks = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../src/modules/config', () => ({ getConfig: mocks.getConfig }));

/**
 * Mock real electron BrowserWindow API
 */
vi.mock('electron', () => {
  // Use "as unknown as" because vi.fn() does not have static methods
  const bw = vi.fn() as unknown as MockedClass<typeof BrowserWindow>;
  bw.getAllWindows = vi.fn(() => bw.mock.instances);
  bw.prototype.loadURL = vi.fn((_: string, __?: Electron.LoadURLOptions) => Promise.resolve());
  bw.prototype.loadFile = vi.fn((_: string, __?: Electron.LoadFileOptions) => Promise.resolve());
  // Use "any" because the on function is overloaded
  bw.prototype.on = vi.fn<any>();
  bw.prototype.destroy = vi.fn();
  bw.prototype.isDestroyed = vi.fn();
  bw.prototype.isMinimized = vi.fn();
  bw.prototype.focus = vi.fn();
  bw.prototype.restore = vi.fn();
  bw.prototype.setMenuBarVisibility = vi.fn();
  bw.prototype.maximize = vi.fn();
  (bw.prototype as { webContents: unknown }).webContents = { on: vi.fn() };

  const app: Pick<Electron.App, 'getAppPath'> = {
    getAppPath(): string {
      return '';
    },
  };

  return { BrowserWindow: bw, app };
});

beforeEach(() => {
  vi.clearAllMocks();
  destroyAllWindows();
  mocks.getConfig.mockResolvedValue({ settings: {} });
});

test('Should create the main window', async () => {
  const { mock } = vi.mocked(BrowserWindow);
  expect(mock.instances).toHaveLength(0);

  await restoreOrCreateMainWindow();
  expect(mock.instances).toHaveLength(1);
  const instance = mock.instances[0] as MockedObject<BrowserWindow>;
  const loadURLCalls = instance.loadURL.mock.calls.length;
  const loadFileCalls = instance.loadFile.mock.calls.length;
  expect(loadURLCalls + loadFileCalls).toBe(1);
  if (loadURLCalls === 1) {
    expect(instance.loadURL).toHaveBeenCalledWith(expect.stringMatching(/index\.html$/));
  } else {
    expect(instance.loadFile).toHaveBeenCalledWith(expect.stringMatching(/index\.html$/), {
      search: '',
    });
  }
});

test('Should load the main window in the language of the settings', async () => {
  mocks.getConfig.mockResolvedValue({ settings: { language: 'es' } });

  await restoreOrCreateMainWindow();

  const [instance] = vi.mocked(BrowserWindow).mock.instances;
  expect(instance.loadFile).toHaveBeenCalledWith(expect.any(String), { search: 'locale=es' });
});

test('Should still load the main window when the settings cannot be read', async () => {
  mocks.getConfig.mockRejectedValue(new Error('broken config'));

  await restoreOrCreateMainWindow();

  const [instance] = vi.mocked(BrowserWindow).mock.instances;
  expect(instance.loadFile).toHaveBeenCalledWith(expect.any(String), { search: '' });
});

test('Should open one window when asked twice while the settings are read', async () => {
  await Promise.all([restoreOrCreateMainWindow(), restoreOrCreateMainWindow()]);

  expect(vi.mocked(BrowserWindow).mock.instances).toHaveLength(1);
});

test('Should keep the main window at least 1080px wide', async () => {
  await restoreOrCreateMainWindow();

  const [options] = vi.mocked(BrowserWindow).mock.calls[0];
  expect(MAIN_WINDOW_MIN_WIDTH).toBe(1080);
  expect(options).toMatchObject({ minWidth: 1080 });
});

test('Should restore an existing window', async () => {
  const { mock } = vi.mocked(BrowserWindow);

  // Create a window and minimize it.
  await restoreOrCreateMainWindow();
  expect(mock.instances).toHaveLength(1);
  const appWindow = vi.mocked(mock.instances[0]);
  appWindow.isMinimized.mockReturnValueOnce(true);

  await restoreOrCreateMainWindow();
  expect(mock.instances).toHaveLength(1);
  expect(appWindow.restore).toHaveBeenCalledOnce();
});

test('Should create a new window if the previous one was destroyed', async () => {
  const { mock } = vi.mocked(BrowserWindow);

  // Create a window and destroy it.
  await restoreOrCreateMainWindow();
  expect(mock.instances).toHaveLength(1);
  const appWindow = vi.mocked(mock.instances[0]);
  appWindow.isDestroyed.mockReturnValueOnce(true);

  destroyAllWindows();

  await restoreOrCreateMainWindow();
  expect(mock.instances).toHaveLength(2);
});
