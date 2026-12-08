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

// sdk-commands before 7.35.1 relays comms via `@dcl/mini-comms`, which builds peer updates without `recipients`. Some
// `@dcl/protocol` builds throw on that and stop the preview. `npm install` keeps a locked build, so the scene keeps it
// until the protocol updates. From 7.35.1, sdk-commands uses its own encoder.
const OWN_RELAY = 'dist/commands/start/server/rooms.js';
const ENCODER = '@dcl/protocol/out-js/decentraland/kernel/comms/rfc5/ws_comms.gen.js';
const UNGUARDED_RECIPIENTS = 'for (const v of message.recipients) {';

type RelayProtocol = 'fine' | 'unguarded' | 'missing';

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

async function relayProtocol(projectPath: string): Promise<RelayProtocol> {
  let miniComms: string;
  try {
    const fromScene = createRequire(path.join(projectPath, 'package.json'));
    const sdkCommands = fromScene.resolve('@dcl/sdk-commands/package.json');
    if (await exists(path.join(path.dirname(sdkCommands), OWN_RELAY))) return 'fine';
    miniComms = createRequire(sdkCommands).resolve('@dcl/mini-comms/package.json');
  } catch {
    return 'fine';
  }
  try {
    const encoder = createRequire(miniComms).resolve(ENCODER);
    const source = await fs.readFile(encoder, 'utf8');
    return source.includes(UNGUARDED_RECIPIENTS) ? 'unguarded' : 'fine';
  } catch {
    return 'missing';
  }
}

// A scene open waits for these, so they give up quickly: offline or behind a failing registry
// the scene opens as it would have without them, and the next open tries again.
const PROTOCOL_UPDATE_TIMEOUT_MS = 30_000;

async function runBounded(projectPath: string, args: string[]): Promise<boolean> {
  const command = run('npm', 'npm', {
    args: [...args, '--fetch-retries=0', '--no-audit', '--no-fund', '--loglevel', 'error'],
    cwd: projectPath,
  });
  let killed: Promise<void> | undefined;
  const timer = setTimeout(() => {
    killed = command.kill().catch(() => undefined);
  }, PROTOCOL_UPDATE_TIMEOUT_MS);
  try {
    await command.wait();
    if (killed) {
      await killed;
      log.warn(`[npm] Timed out running npm ${args[0]} in ${projectPath}`);
      return false;
    }
    return true;
  } catch (error) {
    await killed;
    log.warn(`[npm] npm ${args[0]} failed in ${projectPath}: ${error}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Moves a scene off a `@dcl/protocol` build whose peer update encoder stops the preview, within the version ranges the
 * scene allows, and reinstalls from the lock file when that protocol is missing (an update stopped mid-write).
 * Returns whether it ran and finished.
 */
export async function updateUnguardedProtocol(projectPath: string): Promise<boolean> {
  let state = await relayProtocol(projectPath);
  let updated = false;
  if (state === 'unguarded') {
    log.info(`[npm] Updating @dcl/protocol in ${projectPath}`);
    updated = await runBounded(projectPath, ['update', '@dcl/protocol']);
    if (!updated) state = await relayProtocol(projectPath);
  }
  if (state === 'missing') {
    log.info(`[npm] Reinstalling ${projectPath}: its preview relay lacks @dcl/protocol`);
    await runBounded(projectPath, ['install']);
  }
  return updated;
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
