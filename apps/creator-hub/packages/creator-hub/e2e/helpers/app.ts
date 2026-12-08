import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ElectronApplication } from 'playwright';
import { _electron as electron } from 'playwright';
import { CONFIG_FILE_NAME, SCENES_DIRECTORY, SETTINGS_DIRECTORY } from '../../shared/paths';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the creator-hub package root (where the built app lives). */
export const creatorHubDir = join(__dirname, '..', '..');

/**
 * Path of the packaged app's executable inside `dist/`. Walked, not concatenated: `productName`
 * has spaces and the arch suffix is not known ahead of time.
 */
export function resolvePackagedApp(): string {
  const override = process.env.E2E_APP_PATH;
  if (override) {
    const bundle = resolve(override);
    if (!existsSync(bundle)) throw new Error(`e2e: E2E_APP_PATH does not exist: ${bundle}`);
    if (!bundle.endsWith('.app')) return bundle;

    const macOsDir = join(bundle, 'Contents', 'MacOS');
    if (!existsSync(macOsDir)) throw new Error(`e2e: not an app bundle, no ${macOsDir}`);
    return join(macOsDir, readdirSync(macOsDir)[0]);
  }

  const distRoot = join(creatorHubDir, 'dist');
  const hint = 'run `pnpm run compile` in packages/creator-hub first, or set E2E_APP_PATH';

  if (!existsSync(distRoot)) throw new Error(`e2e: no ${distRoot} — ${hint}`);

  for (const macDir of readdirSync(distRoot).filter(entry => entry.startsWith('mac'))) {
    const bundle = readdirSync(join(distRoot, macDir)).find(entry => entry.endsWith('.app'));
    if (!bundle) continue;
    const macOsDir = join(distRoot, macDir, bundle, 'Contents', 'MacOS');
    if (!existsSync(macOsDir)) continue;
    const [executable] = readdirSync(macOsDir);
    if (executable) return join(macOsDir, executable);
  }

  throw new Error(`e2e: no .app/Contents/MacOS/<binary> under ${distRoot} — ${hint}`);
}

/** A launched app and the throwaway directories it was given. Call `cleanup()` in teardown. */
export type LaunchedApp = {
  electronApp: ElectronApplication;
  /** Throwaway `--user-data-dir`. Scenes live under `<userData>/Scenes`, so assertions resolve there. */
  userDataDir: string;
  /** Removes the throwaway user-data and home directories. Safe to call more than once. */
  cleanup: () => void;
};

/**
 * Launch with retries: a cold Electron start is the flakiest CI step. Each launch gets a fresh
 * `--user-data-dir` (no persisted sign-in, no developer scenes) and a fresh `HOME`. `<userData>/Scenes`
 * is created before launch so the legacy migration does not copy scenes into the profile.
 */
export async function launchApp(
  options: { attempts?: number; extraArgs?: string[] } = {},
): Promise<LaunchedApp> {
  const { attempts = 3, extraArgs = [] } = options;
  const userDataDir = mkdtempSync(join(tmpdir(), 'creator-hub-e2e-data-'));
  const homeDir = mkdtempSync(join(tmpdir(), 'creator-hub-e2e-home-'));
  mkdirSync(join(userDataDir, SCENES_DIRECTORY));
  mkdirSync(join(userDataDir, SETTINGS_DIRECTORY));
  writeFileSync(
    join(userDataDir, SETTINGS_DIRECTORY, CONFIG_FILE_NAME),
    JSON.stringify({
      // Scenes open in Bevy, the renderer creators get by default.
      settings: {
        scenesPath: join(userDataDir, SCENES_DIRECTORY),
        scenesPathPromoted: true,
        renderer: 'bevy',
        bevyRendererPromoted: true,
      },
    }),
  );

  const cleanup = () => {
    for (const dir of [userDataDir, homeDir]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors — the OS reclaims the temp dir eventually
      }
    }
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const electronApp = await electron.launch({
        executablePath: resolvePackagedApp(),
        // No `args: ['.']` and no `cwd`: a packaged app resolves its own resources.
        args: [`--user-data-dir=${userDataDir}`, ...extraArgs],
        env: {
          ...process.env,
          HOME: homeDir,
          // The app runs its scene preview server on this port.
          PORT: '3001',
        },
        timeout: 60_000,
      });
      return { electronApp, userDataDir, cleanup };
    } catch (error) {
      lastError = error;
      console.warn(`[e2e] Electron launch attempt ${attempt}/${attempts} failed:`, error);
    }
  }

  cleanup();
  throw lastError;
}
