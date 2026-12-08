import path from 'path';
import { app } from 'electron';
import log from 'electron-log';
import { restoreOrCreateWindow } from './window';

/**
 * Path to the devtools-frontend directory: the package folder in dev, extraResources (Resources/devtools-frontend on macOS) in prod.
 */
function getDevToolsFrontendPath(): string {
  if (import.meta.env.DEV) {
    return path.join(app.getAppPath(), '..', 'devtools-frontend');
  }
  return path.join(process.resourcesPath, 'devtools-frontend');
}

export function openDevToolsWindow(port: number): void {
  try {
    const devtoolsPath = `devtools-${port}`;

    const win = restoreOrCreateWindow(devtoolsPath, {
      show: true,
      title: `DevTools - CDP Server (port ${port})`,
      width: 1200,
      height: 800,
      webPreferences: {
        webSecurity: false,
      },
    });

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      log.error('[DevTools] Failed to load:', { errorCode, errorDescription, validatedURL });
    });

    const devtoolsFrontendPath = getDevToolsFrontendPath();
    const devtoolsUrl = `file://${devtoolsFrontendPath}/devtools_app.html?ws=127.0.0.1:${port}&panel=network`;
    win.loadURL(devtoolsUrl);

    log.info('[DevTools] Window opened for port:', port);
  } catch (error) {
    log.error('[DevTools] Failed to open window:', error);
  }
}
