import log from 'electron-log/main';

import {
  OPTIMIZE_PROGRESS_EVENT,
  type OptimizeOptions,
  type OptimizeProgress,
  type OptimizeResult,
  type OptimizeToolsInfo,
  type OptimizeWorkerJob,
} from '/shared/types/optimizer';

import { MAIN_WINDOW_ID } from '../../mainWindow';
import { StreamError, run as runBin } from '../bin';
import { ensureWorkerPackage } from '../downloaded-tools';
import { resolveNodeRuntime } from '../node-runtime';
import { getWindow } from '../window';
import { loadManifest, revertFromManifest } from './backup';
import { createWorkerOutputReader } from './protocol';
import { scan } from './scan';
import { getToolsDir, getToolsInfo, installTools as installToolchain } from './tools';

export { scan };

const WORKER_PKG = '@dcl-creator-hub/optimizer-worker';
const WORKER_BIN = 'optimizer-worker';

// One run at a time, app-wide: the modal disables its buttons, but IPC is open to any renderer, and two runs (or a run
// and a revert) would race on the backup, manifest and GLB writes.
let running: Promise<unknown> | null = null;

async function exclusive<T>(what: string, task: () => Promise<T>): Promise<T> {
  if (running) throw new Error(`Cannot ${what}: an optimization is already in progress.`);
  const promise = task();
  running = promise;
  try {
    return await promise;
  } finally {
    if (running === promise) running = null;
  }
}

function emitProgress(projectPath: string, progress: Omit<OptimizeProgress, 'path'>): void {
  const window = getWindow(MAIN_WINDOW_ID);
  if (window && !window.isDestroyed()) {
    const payload: OptimizeProgress = { path: projectPath, ...progress };
    window.webContents.send(OPTIMIZE_PROGRESS_EVENT, payload);
  }
}

export async function tools(): Promise<OptimizeToolsInfo> {
  return getToolsInfo();
}

export async function installTools(projectPath: string): Promise<OptimizeToolsInfo> {
  await installToolchain(message =>
    emitProgress(projectPath, { phase: 'install', current: 0, total: 0, message }),
  );
  return getToolsInfo();
}

export function run(projectPath: string, options: OptimizeOptions): Promise<OptimizeResult> {
  return exclusive('start a run', () => runWorker(projectPath, options));
}

const STDERR_TAIL_LINES = 10;

// A worker that dies before main() runs (a native module that fails to load, an OOM kill) writes no error line, only
// "exited with code=1". The reason is on stderr, so surface it.
function describeExit(exitError: Error, stderr: Buffer): string {
  const text = stderr.toString('utf8').trim();
  if (!text) return exitError.message;
  log.error(`[Optimizer] worker stderr:\n${text}`);
  const tail = text.split(/\r?\n/).slice(-STDERR_TAIL_LINES).join('\n');
  return `${exitError.message}\n${tail}`;
}

async function runWorker(projectPath: string, options: OptimizeOptions): Promise<OptimizeResult> {
  const info = await getToolsInfo();
  if (info.status !== 'ready') throw new Error('The optimizer tools are not installed yet.');
  await ensureWorkerPackage({
    toolsDir: getToolsDir(),
    pkg: WORKER_PKG,
    bin: WORKER_BIN,
    bundle: 'optimizer-worker.js',
  });

  // The toolchain is built for real Node's ABI. Without a Node binary, resolveNodeRuntime falls back to Electron, and sharp
  // has no prebuilt binary for that ABI, so the worker dies on an uninformative native load error.
  if (resolveNodeRuntime().source === 'electron') {
    throw new Error('Could not find the Node runtime the optimizer needs to run.');
  }

  const job: OptimizeWorkerJob = { command: 'run', projectPath, options };
  const toolsDir = getToolsDir();
  const child = runBin(WORKER_PKG, WORKER_BIN, {
    workspace: toolsDir,
    cwd: toolsDir,
    env: { OPTIMIZER_JOB: JSON.stringify(job) },
  });

  // Progress is read off the live stdout stream. The OUTCOME is parsed from the complete buffer: bin's 'exit' handler
  // calls cleanup(), which removes the data listeners, and 'exit' can fire before stdio drains, dropping the last chunks.
  // wait() resolves with it, and StreamError carries it on failure.
  const live = createWorkerOutputReader({
    onLog: line => log.info(`[Optimizer] ${line}`),
    onMessage: message => {
      if (message.type === 'progress') emitProgress(projectPath, message.progress);
    },
  });
  child.process.stdout?.on('data', (chunk: Buffer) => live.push(chunk));

  let stdout: Buffer;
  let stderr: Buffer = Buffer.alloc(0);
  let exitError: Error | null = null;
  try {
    stdout = await child.wait();
  } catch (error) {
    stdout = error instanceof StreamError ? error.stdout : Buffer.alloc(0);
    stderr = error instanceof StreamError ? error.stderr : Buffer.alloc(0);
    exitError = error instanceof Error ? error : new Error(String(error));
  }

  let result: OptimizeResult | null = null;
  let failure: string | null = null;
  const outcome = createWorkerOutputReader({
    onMessage: message => {
      if (message.type === 'result') result = message.result;
      else if (message.type === 'error') failure = message.message;
    },
  });
  outcome.push(stdout);
  outcome.flush();

  if (failure) throw new Error(failure);
  if (exitError) throw new Error(describeExit(exitError, stderr));
  if (!result) throw new Error('The optimizer worker exited without a result.');
  return result;
}

export function revert(projectPath: string): Promise<{ restored: number }> {
  return exclusive('revert', async () => {
    const manifest = await loadManifest(projectPath);
    if (!manifest) return { restored: 0 };
    const restored = await revertFromManifest(projectPath, manifest);
    return { restored };
  });
}
