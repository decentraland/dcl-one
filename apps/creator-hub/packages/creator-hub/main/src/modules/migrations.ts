import path from 'path';
import fs from 'fs/promises';
import log from 'electron-log/main';
import { captureException } from '@sentry/electron/main';

import { future } from '/shared/future';
import { SCENES_DIRECTORY } from '/shared/paths';
import { FileSystemStorage, type IFileSystemStorage } from '/shared/types/storage';
import { type Config, CURRENT_CONFIG_VERSION, mergeConfig } from '/shared/types/config';

import { getAppHomeLegacy, getUserDataPath } from './electron';
import { CONFIG_PATH, getDefaultConfig } from './config';

const migrationsFuture = future<void>();

export async function waitForMigrations(): Promise<void> {
  return migrationsFuture;
}

export async function runMigrations() {
  try {
    log.info('[Migrations] Starting migrations');
    const configStorage = await FileSystemStorage.getOrCreate<Config>(CONFIG_PATH);
    await migrateLegacyPaths(configStorage);
    await migrateToV2(configStorage);
    log.info('[Migrations] Migrations completed');
    migrationsFuture.resolve();
  } catch (error) {
    captureException(error, { tags: { source: 'migrations' } });
    const err = error instanceof Error ? error : new Error(String(error));
    migrationsFuture.reject(err);
    throw error;
  }
}

async function migrateToV2(storage: IFileSystemStorage<Config>) {
  log.info('[Migration] Checking if migration to V2 is needed');

  try {
    const config = await storage.getAll();

    if (config.version !== 1) {
      log.info('[Migration] Config version is not 1, skipping V2 migration');
      return;
    }

    log.info('[Migration] Starting V2 migration');

    if (config.settings?.scenesPath) {
      log.info('[Migration] Scanning scenesPath for scenes');

      const scenesPath = path.isAbsolute(config.settings.scenesPath)
        ? config.settings.scenesPath
        : path.join(getUserDataPath(), config.settings.scenesPath);

      try {
        const entries = await fs.readdir(scenesPath, { withFileTypes: true });
        const validScenePaths: string[] = [];

        for (const entry of entries) {
          if (!entry.isDirectory()) continue;

          const fullPath = path.join(scenesPath, entry.name);
          if (await isValidScene(fullPath)) {
            validScenePaths.push(fullPath);
            log.info('[Migration] Found valid scene:', fullPath);
          }
        }

        const existingPaths = config.workspace?.paths || [];

        const uniquePaths = [...new Set([...existingPaths, ...validScenePaths])];

        if (!config.workspace) {
          config.workspace = { paths: [] };
        }

        config.workspace.paths = uniquePaths;

        log.info('[Migration] Updated workspace paths:', uniquePaths);
      } catch (error) {
        log.error('[Migration] Error scanning scenesPath:', error);
        throw error;
      }
    }

    config.version = CURRENT_CONFIG_VERSION;
    await storage.setAll(config);
    log.info('[Migration] Successfully completed V2 migration');
  } catch (error) {
    log.error('[Migration] Error in V2 migration:', error);
    throw error;
  }
}

async function isValidScene(scenePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(scenePath);
    if (!stats.isDirectory()) {
      log.info('[Migration] Not a directory:', scenePath);
      return false;
    }

    const sceneJsonPath = path.join(scenePath, 'scene.json');
    await fs.stat(sceneJsonPath);
    return true;
  } catch (err) {
    log.info('[Migration] Invalid scene:', scenePath, err instanceof Error ? err.message : '');
    return false;
  }
}

async function copyScene(sourcePath: string, targetPath: string) {
  log.info('[Migration] Copying scene:', { from: sourcePath, to: targetPath });

  await fs.mkdir(targetPath, { recursive: true });

  const entries = await fs.readdir(sourcePath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules') {
      log.info('[Migration] Skipping node_modules directory for scene:', sourcePath);
      continue;
    }

    const srcPath = path.join(sourcePath, entry.name);
    const destPath = path.join(targetPath, entry.name);
    await fs.cp(srcPath, destPath, { recursive: true });
  }

  log.info('[Migration] Successfully copied scene:', sourcePath);
}

async function migrateLegacyPaths(configStorage: IFileSystemStorage<Config>) {
  log.info('[Migration] Starting legacy paths migration');
  const userDataPath = getUserDataPath();
  const appHomeLegacy = getAppHomeLegacy();
  const normalizedLegacyPath = path.normalize(appHomeLegacy);

  log.info('[Migration] Paths:', {
    userDataPath,
    appHomeLegacy,
  });

  const scenesPath = path.join(userDataPath, SCENES_DIRECTORY);
  try {
    await fs.stat(scenesPath);
    log.info('[Migration] Scenes directory already exists, skipping migration');
    return;
  } catch {
    log.info('[Migration] Creating scenes directory:', scenesPath);
    await fs.mkdir(scenesPath, { recursive: true });
  }

  try {
    const legacyConfigPath = path.join(appHomeLegacy, 'config.json');
    let config: { workspace?: { paths?: string[] }; settings?: { scenesPath?: string } } = {};

    try {
      log.info('[Migration] Reading config.json from legacy path');
      const configContent = await fs.readFile(legacyConfigPath, 'utf8');
      config = JSON.parse(configContent);
    } catch {
      log.info('[Migration] No config.json found in legacy path, skipping migration');
      return;
    }

    if (config.settings?.scenesPath) {
      const normalizedScenesPath = path.normalize(config.settings.scenesPath);
      if (normalizedScenesPath === normalizedLegacyPath) {
        log.info('[Migration] Updating default scenes path:', {
          from: normalizedScenesPath,
          to: scenesPath,
        });
        config.settings.scenesPath = scenesPath;
      }
    }

    if (config.workspace?.paths?.length) {
      const updatedPaths: string[] = [];
      for (const scenePath of config.workspace.paths) {
        const normalizedPath = path.normalize(scenePath);

        if (!normalizedPath.startsWith(normalizedLegacyPath)) {
          log.info('[Migration] Skipping path outside legacy directory:', scenePath);
          updatedPaths.push(scenePath);
          continue;
        }

        if (!(await isValidScene(normalizedPath))) {
          log.info('[Migration] Skipping invalid scene:', scenePath);
          updatedPaths.push(scenePath);
          continue;
        }

        const relativePath = path.relative(normalizedLegacyPath, normalizedPath);
        const newPath = path.join(scenesPath, relativePath);
        await copyScene(normalizedPath, newPath);
        updatedPaths.push(newPath);
      }

      config.workspace.paths = updatedPaths;
    } else {
      log.info('[Migration] No workspace paths found in config.json');
    }

    log.info('[Migration] Writing updated config.json to:', CONFIG_PATH);
    const defaultConfig = getDefaultConfig();
    await configStorage.setAll(mergeConfig(config as Partial<Config>, defaultConfig));
    log.info('[Migration] Successfully migrated config.json');

    log.info('[Migration] Legacy paths migration completed successfully');
  } catch (error) {
    log.error('[Migration] Error during migration:', error);
    try {
      log.info('[Migration] Cleaning up scenes directory after failure');
      await fs.rm(scenesPath, { recursive: true, force: true });
      log.info('[Migration] Successfully cleaned up scenes directory');
    } catch (cleanupError) {
      log.error('[Migration] Failed to cleanup scenes directory:', cleanupError);
    }
    throw error;
  }
}
