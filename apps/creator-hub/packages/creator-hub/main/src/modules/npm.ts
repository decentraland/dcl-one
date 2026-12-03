import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Outdated } from '/shared/types/npm';
import log from 'electron-log/main';

import { run, StreamError } from './bin';

export async function install(
  path: string,
  packages: string[] = [],
  { ignoreScripts = false }: { ignoreScripts?: boolean } = {},
) {
  const installCommand = run('npm', 'npm', {
    args: [
      'install',
      '--loglevel',
      'error',
      '--save-exact',
      ...(ignoreScripts ? ['--ignore-scripts'] : []),
      ...packages,
    ],
    cwd: path,
  });
  await installCommand.wait();
}

// The preview's comms relay in `@dcl/sdk-commands` before 7.35.1 comes from `@dcl/mini-comms`,
// which builds peer updates without the `recipients` field. Some `@dcl/protocol` builds throw on
// such an update, which stops the preview; newer ones encode it. `npm install` keeps a locked
// build, so a scene that installed one of those keeps it until the protocol is updated.
const MINI_COMMS_LOCATIONS = [
  'node_modules/@dcl/mini-comms',
  'node_modules/@dcl/sdk-commands/node_modules/@dcl/mini-comms',
];
const UNGUARDED_RECIPIENTS = 'for (const v of message.recipients) {';

async function relaysWithUnguardedProtocol(projectPath: string): Promise<boolean> {
  for (const location of MINI_COMMS_LOCATIONS) {
    try {
      const fromMiniComms = createRequire(path.join(projectPath, location, 'package.json'));
      const encoder = fromMiniComms.resolve(
        '@dcl/protocol/out-js/decentraland/kernel/comms/rfc5/ws_comms.gen.js',
      );
      if ((await fs.readFile(encoder, 'utf8')).includes(UNGUARDED_RECIPIENTS)) return true;
    } catch {
      // no mini-comms here, or a protocol without that encoder
    }
  }
  return false;
}

// A scene open waits for the update, so it gives up quickly: offline or behind a failing
// registry the scene opens as it would have without it, and the next open tries again.
const PROTOCOL_UPDATE_TIMEOUT_MS = 30_000;

/**
 * Moves a scene off a `@dcl/protocol` build whose peer update encoder stops the preview, within
 * the version ranges the scene already allows. Returns whether the update ran and finished.
 */
export async function updateUnguardedProtocol(projectPath: string): Promise<boolean> {
  if (!(await relaysWithUnguardedProtocol(projectPath))) return false;
  log.info(`[npm] Updating @dcl/protocol in ${projectPath}`);
  const updateCommand = run('npm', 'npm', {
    args: [
      'update',
      '@dcl/protocol',
      '--fetch-retries=0',
      '--no-audit',
      '--no-fund',
      '--loglevel',
      'error',
    ],
    cwd: projectPath,
  });
  let killed: Promise<void> | undefined;
  const timer = setTimeout(() => {
    killed = updateCommand.kill().catch(() => undefined);
  }, PROTOCOL_UPDATE_TIMEOUT_MS);
  try {
    await updateCommand.wait();
    // stopping npm settles wait() without an error
    if (killed) {
      await killed;
      log.warn(`[npm] Timed out updating @dcl/protocol in ${projectPath}`);
      return false;
    }
    return true;
  } catch (error) {
    await killed;
    log.warn(`[npm] Could not update @dcl/protocol in ${projectPath}: ${error}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function getContextFiles(path: string) {
  log.info(`[Get-context-files] Running get-context-files in path: ${path}`);

  try {
    const contextCommand = run('@dcl/sdk-commands', 'sdk-commands', {
      args: ['get-context-files'],
      cwd: path,
      workspace: path,
    });

    contextCommand.on(
      /.*/,
      data => {
        log.info(`[Get-context-files] ${data}`);
      },
      { type: 'stdout' },
    );

    await contextCommand.wait();
  } catch (e) {
    log.error(`[Get-context-files] Error running get-context-files: ${e}`);
  }
}

/**
 * Fetches information about outdated dependencies for a given project directory.
 * It runs the `npm outdated` command and parses the output to return a list of outdated packages.
 *
 * @param _path - The directory path where the npm command should be executed.
 * @param packages - An optional array of specific package names to check for outdated versions.
 * @returns A Promise that resolves to an object containing details about outdated packages.
 *          If no outdated packages are found or an error occurs, an empty object is returned.
 */
export async function getOutdatedDeps(_path: string, packages: string[] = []): Promise<Outdated> {
  try {
    const npmOutdated = run('npm', 'npm', {
      args: ['outdated', '--depth=0', '--json', ...packages],
      cwd: _path,
    });

    await npmOutdated.wait();
    return {};
  } catch (e) {
    if (e instanceof StreamError) {
      return parseOutdated(e.stdout);
    }
    return {};
  }
}

/**
 * Parses the result of `npm outdated --depth=0 --json` to match the `Outdated` structure.
 * Handles cases where the package info may be an array or an object.
 *
 * @param buffer - The Buffer output from the `npm outdated` command.
 * @returns An object matching the `Outdated` type, containing package names with their current and latest versions.
 */
export function parseOutdated(buffer: Buffer): Outdated {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));

    const result: Outdated = {};
    for (const [pkg, info] of Object.entries(parsed)) {
      if (Array.isArray(info) && info.length > 0) {
        result[pkg] = {
          current: info[0].current,
          latest: info[0].latest,
        };
      } else if (info && typeof info === 'object' && 'current' in info && 'latest' in info) {
        result[pkg] = {
          current: info.current as string,
          latest: info.latest as string,
        };
      }
    }

    return result;
  } catch (_) {
    return {};
  }
}
