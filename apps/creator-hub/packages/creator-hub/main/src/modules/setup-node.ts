import path from 'path';
import fs from 'fs';
import { platform } from 'os';
import { app } from 'electron';
import log from 'electron-log/main';
import { writeCmdShim } from './cmd-shim';
import { getBinPath, getNodeCmdPath } from './path';

const LEGACY_NODE_LINK = path.join(app.getAppPath(), '../app.asar.unpacked', 'node');

function removeLegacyNodeLink() {
  if (platform() === 'win32') return;
  try {
    if (fs.lstatSync(LEGACY_NODE_LINK).isSymbolicLink()) fs.rmSync(LEGACY_NODE_LINK);
  } catch {
    /* not there, or the bundle is read-only */
  }
}

function joinEnvPaths(...paths: string[]) {
  return paths.filter(Boolean).join(path.delimiter);
}

/**
 * PATH entries this module prepends to the app's environment. Both hold shims that only work inside Creator Hub:
 * `node` links to the Electron executable. Anything the Hub launches for the user (an external editor, each
 * terminal in it) must drop them, or `node` re-launches Creator Hub.
 */
let injectedPathEntries: string[] = [];

export function getInjectedPathEntries(): string[] {
  return injectedPathEntries;
}

function isReadOnlyFolder(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EROFS' || code === 'EACCES' || code === 'EPERM';
}

/**
 * Links `nodeCmdPath` to `nodeBinPath`. False when the folder is read-only; children then use the bundled Node
 * (node-runtime.ts). `lstat`, because `stat` follows links.
 */
function linkNode(nodeCmdPath: string, nodeBinPath: string): boolean {
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(nodeCmdPath);
  } catch {
    existing = undefined;
  }
  if (existing?.isSymbolicLink() && fs.readlinkSync(nodeCmdPath) === nodeBinPath) {
    log.info('[Install] Node binaries already installed');
    return true;
  }

  log.info(`[Install] Installing node bin linking from ${nodeCmdPath} to ${nodeBinPath}`);
  try {
    fs.mkdirSync(path.dirname(nodeCmdPath), { recursive: true });
    if (existing) fs.rmSync(nodeCmdPath);
    if (platform() === 'win32') {
      writeCmdShim(nodeBinPath, nodeCmdPath.replace(/\.cmd$/, '')).catch(error =>
        log.error('[Install] Could not write the node launchers:', error),
      );
    } else {
      fs.symlinkSync(nodeBinPath, nodeCmdPath);
    }
    return true;
  } catch (error) {
    if (!isReadOnlyFolder(error)) throw error;
    log.warn(`[Install] The node shim folder is read-only, no node link: ${nodeCmdPath}`);
    return false;
  }
}

export function setupNodeBinary() {
  if (import.meta.env.DEV || import.meta.env.TEST) {
    return;
  }

  removeLegacyNodeLink();
  const nodeCmdPath = getNodeCmdPath();
  const nodeBinPath = process.execPath;
  const npmBinPath = getBinPath('npm', 'npm');

  if (linkNode(nodeCmdPath, nodeBinPath)) {
    injectedPathEntries = [path.dirname(nodeCmdPath), path.dirname(npmBinPath)];
    process.env.PATH = joinEnvPaths(...injectedPathEntries, process.env.PATH || '');
  }

  if (platform() !== 'win32') {
    process.env.PATH = joinEnvPaths(process.env.PATH || '', '/usr/local/bin');
  }

  log.info('[Install] node command:', nodeCmdPath);
  log.info('[Install] node bin:', nodeBinPath);
  log.info('[Install] npm bin:', npmBinPath);
  log.info('[Install] $PATH', process.env.PATH);
}
