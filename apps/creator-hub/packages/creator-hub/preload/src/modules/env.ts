import { ipcRenderer } from 'electron';
import { Env } from '/shared/types/env';

/**
 * Synchronous environment setting. A main-process `--env=` argument (dev, dcl-one or prod) wins over the
 * build-time environment.
 * @returns 'dev', 'dcl-one' or 'prod'
 */
export function getEnv(): Env {
  try {
    const envOverride = ipcRenderer.sendSync('electron.getEnvOverride') as Env | null;
    if (envOverride) {
      return envOverride;
    }
  } catch (err) {
    console.warn('[env] Failed to get CLI override from main process:', err);
  }

  return import.meta.env.DEV ? Env.DEV : Env.PROD;
}

/** Whether an `--env` launch argument picked the environment, so the settings can't change it. */
export function isEnvFromArgument(): boolean {
  try {
    return ipcRenderer.sendSync('electron.isEnvFromArgument') === true;
  } catch (err) {
    console.warn('[env] Failed to read the environment source from main process:', err);
    return false;
  }
}
