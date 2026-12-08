import fs from 'node:fs';
import path from 'node:path';
import log from 'electron-log/main';
import { getBinPath, getNodeShimDir, joinEnvPaths } from './path';

export type NodeRuntimeSource = 'bundled' | 'system' | 'electron';

export type NodeRuntime = {
  source: NodeRuntimeSource;
  node: string;
  binDir: string;
  npmCli: string;
  npxCli: string;
};

const IS_WINDOWS = process.platform === 'win32';
const NODE_BINARY = IS_WINDOWS ? 'node.exe' : 'node';

function npmCliDir(node: string) {
  const prefix = IS_WINDOWS ? path.dirname(node) : path.dirname(path.dirname(node));
  return path.join(prefix, ...(IS_WINDOWS ? [] : ['lib']), 'node_modules', 'npm', 'bin');
}

function getNodeRuntime(source: 'bundled' | 'system', node: string): NodeRuntime {
  const npmDir = npmCliDir(node);
  const shipsNpm = fs.existsSync(path.join(npmDir, 'npm-cli.js'));
  return {
    source,
    node,
    binDir: path.dirname(node),
    npmCli: shipsNpm ? path.join(npmDir, 'npm-cli.js') : getBinPath('npm', 'npm'),
    npxCli: shipsNpm ? path.join(npmDir, 'npx-cli.js') : getBinPath('npm', 'npx'),
  };
}

function findNodeOnPath(): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || path.resolve(dir) === path.resolve(getNodeShimDir())) continue;
    const candidate = path.join(dir, NODE_BINARY);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function getBundledNodePath(): string | null {
  const bundled = path.join(
    process.resourcesPath,
    'node-bin',
    ...(IS_WINDOWS ? [NODE_BINARY] : ['bin', NODE_BINARY]),
  );
  return fs.existsSync(bundled) ? bundled : null;
}

export function resolveNodeRuntime(): NodeRuntime {
  if (import.meta.env.DEV || import.meta.env.TEST) {
    const devNode = findNodeOnPath();
    return devNode ? getNodeRuntime('system', devNode) : getElectronRuntime();
  }

  const bundled = getBundledNodePath();
  if (bundled) return getNodeRuntime('bundled', bundled);

  const systemNode = findNodeOnPath();
  if (systemNode) {
    log.warn(`[NodeRuntime] Bundled Node not found, using system Node at ${systemNode}`);
    return getNodeRuntime('system', systemNode);
  }

  log.warn('[NodeRuntime] Bundled Node not found and no Node on PATH, using Electron as Node');
  return getElectronRuntime();
}

function getElectronRuntime(): NodeRuntime {
  return {
    source: 'electron',
    node: process.execPath,
    binDir: getNodeShimDir(),
    npmCli: getBinPath('npm', 'npm'),
    npxCli: getBinPath('npm', 'npx'),
  };
}

export function getChildEnv(
  runtime: NodeRuntime,
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...extra,
    PATH: joinEnvPaths(runtime.binDir, getNodeShimDir(), process.env.PATH),
  };
  if (runtime.source === 'electron') {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

export function resolveBin(
  runtime: NodeRuntime,
  pkg: string,
  bin: string,
  workspace?: string,
): string {
  if (pkg !== 'npm') return getBinPath(pkg, bin, workspace);
  return bin === 'npx' ? runtime.npxCli : runtime.npmCli;
}
