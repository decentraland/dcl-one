import { fileURLToPath } from 'node:url';
import { type BrowserWindow } from 'electron';

import { createWindow, focusWindow, getWindow } from './modules/window';

export const MAIN_WINDOW_ID = 'main';

export const MAIN_WINDOW_MIN_WIDTH = 1080;

async function createMainWindow(id: string) {
  const window = createWindow(id, { minWidth: MAIN_WINDOW_MIN_WIDTH });
  window.setMenuBarVisibility(false);
  window.maximize();

  /**
   * Omitting `show` defaults it to true, which flickers while the html loads and misbehaves on close.
   * Use `show: false` and show on `ready-to-show`. See electron/electron#25012.
   */
  window.on('ready-to-show', () => {
    window.show();

    if (import.meta.env.DEV) {
      window?.webContents.openDevTools();
    }
  });

  if (import.meta.env.DEV && import.meta.env.VITE_DEV_SERVER_URL !== undefined) {
    await window.loadURL(import.meta.env.VITE_DEV_SERVER_URL);
  } else {
    /**
     * Load from the file system with `BrowserWindow.loadFile()` rather than `loadURL()`: `loadURL` mishandles
     * special characters such as `#` in paths.
     */
    await window.loadFile(
      fileURLToPath(new URL('./../../renderer/dist/index.html', import.meta.url)),
    );
  }

  return window;
}

export async function restoreOrCreateMainWindow(): Promise<BrowserWindow> {
  const id = MAIN_WINDOW_ID;
  let window = getWindow(id);

  if (window === undefined) {
    window = await createMainWindow(id);
  }

  focusWindow(window);

  return window;
}
