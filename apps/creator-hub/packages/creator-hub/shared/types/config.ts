import { type AppSettings } from './settings';
import {
  DEFAULT_DEPENDENCY_UPDATE_STRATEGY,
  DEFAULT_PREVIEW_CLIENT,
  DEFAULT_RENDERER,
  RENDERER,
} from './settings';

export const CURRENT_CONFIG_VERSION = 2;

export type EditorConfig = {
  name: string;
  path: string;
  isDefault?: boolean;
  hidden?: boolean;
};

export type Config = {
  version: number;
  workspace: {
    paths: string[];
  };
  settings: AppSettings;
  userId?: string;
  editors?: EditorConfig[];
  installedAt?: string;
  lastVersion?: string;
};

export const DEFAULT_CONFIG: Config = {
  version: CURRENT_CONFIG_VERSION,
  workspace: {
    paths: [],
  },
  settings: {
    scenesPath: '',
    dependencyUpdateStrategy: DEFAULT_DEPENDENCY_UPDATE_STRATEGY,
    previewOptions: {
      debugger: true,
      skipAuthScreen: true,
      enableLandscapeTerrains: true,
      openNewInstance: false,
      multiInstance: false,
      mcp: false,
      showWarnings: true,
      loadRawGltfs: false,
      client: DEFAULT_PREVIEW_CLIENT,
    },
    renderer: DEFAULT_RENDERER,
    aiAssistant: true,
    exposeMcpServer: false,
    useApiKeyFromEnv: false,
    useDevAssetCatalog: false,
  },
  editors: [],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Stored values on top of the defaults. Objects merge key by key; any other stored value replaces the default. */
function mergeOver(defaults: unknown, stored: unknown): unknown {
  if (!isPlainObject(stored)) return stored;
  const base = isPlainObject(defaults) ? defaults : {};
  const merged: Record<string, unknown> = {};
  for (const key of Object.keys(base)) merged[key] = mergeOver(undefined, base[key]);
  for (const key of Object.keys(stored)) {
    // `__proto__` read from the prototype of `base` must not be written: it would change the result's prototype.
    if (key in base && !Object.hasOwn(base, key)) continue;
    const value = stored[key];
    const useDefault = key === 'scenesPath' && typeof value === 'object' && value !== null;
    merged[key] = (useDefault && base[key]) || mergeOver(base[key], value);
  }
  return merged;
}

export function mergeConfig(target: Partial<Config>, source: Config): Config {
  return mergeOver(source, target) as Config;
}

export function dropGuiEditorSetting(settings: Partial<AppSettings> | undefined): void {
  if (settings) {
    delete (settings as Record<string, unknown>).guiEditor;
  }
}

export function dropExperimentalSetting(settings: Partial<AppSettings> | undefined): void {
  if (settings) {
    delete (settings as Record<string, unknown>).experimental;
  }
}

export function dropCompressAssetsSettings(settings: Partial<AppSettings> | undefined): void {
  if (!settings) return;
  delete (settings as Record<string, unknown>).optimizedAssetsByPath;
  if (settings.previewOptions) {
    delete (settings.previewOptions as Record<string, unknown>).optimizedAssets;
  }
}

export function promoteAiAssistantSetting(settings: Partial<AppSettings> | undefined): void {
  if (settings && !settings.aiAssistantPromoted) {
    settings.aiAssistant = true;
    settings.aiAssistantPromoted = true;
  }
}

/** Switches the renderer to Bevy once, on merged unpromoted settings. Creators can still go back to Babylon in Settings. */
export function promoteBevyRenderer(settings: Partial<AppSettings> | undefined): void {
  if (settings && !settings.bevyRendererPromoted) {
    settings.renderer = RENDERER.BEVY;
    settings.bevyRendererPromoted = true;
  }
}

const withoutTrailingSeparator = (value: string) => value.replace(/[\\/]+$/, '');

/**
 * Moves the scenes folder off the hidden app data folder, once, on merged unpromoted settings.
 * Only an install whose old folder holds no scenes moves; a folder the user chose is never touched.
 */
export function promoteScenesPath(
  settings: Partial<AppSettings> | undefined,
  {
    storedPath,
    legacyPath,
    defaultPath,
    legacyHasScenes,
  }: {
    storedPath: string | undefined;
    legacyPath: string;
    defaultPath: string;
    legacyHasScenes: boolean;
  },
): void {
  if (!settings || settings.scenesPathPromoted) return;
  const current = storedPath || legacyPath;
  const isLegacy = withoutTrailingSeparator(current) === withoutTrailingSeparator(legacyPath);
  if (isLegacy) settings.scenesPath = legacyHasScenes ? legacyPath : defaultPath;
  settings.scenesPathPromoted = true;
}

/** Enables the debug console once, on merged unpromoted settings; this is now the only way an existing install gets it. */
export function promoteDebugConsoleSetting(settings: Partial<AppSettings> | undefined): void {
  if (settings && settings.previewOptions && !settings.debugConsolePromoted) {
    settings.previewOptions.debugger = true;
    settings.debugConsolePromoted = true;
  }
}
