import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import log from 'electron-log/main';

import {
  OPTIMIZE_PROGRESS_EVENT,
  type OptimizeOptions,
  type OptimizeProgress,
  type OptimizeResult,
  type OptimizeToolsInfo,
  type OptimizeWorkerJob,
  type OptimizeWorkerMessage,
  type TextureResizeRequest,
} from '/shared/types/optimizer';

import { MAIN_WINDOW_ID } from '../../main-window-id';
import { StreamError, run as runBin } from '../bin';
import { ensureWorkerPackage } from '../downloaded-tools';
import { resolveNodeRuntime } from '../node-runtime';
import { getWindow } from '../window';
import { loadManifest, revertFromManifest } from './backup';
import { createWorkerOutputReader } from './protocol';
import { assertResizeRequest } from './resize-request';
import { scan } from './scan';
import { getToolsDir, getToolsInfo, installTools as installToolchain } from './tools';

export { scan };

// Host side of the optimizer. The heavy pipeline (pipeline.ts) runs in a worker child process on
// the bundled real Node, with the downloaded toolchain on its module path; this module only
// installs that toolchain, spawns the worker, relays its progress to the renderer, and handles
// the fs-only operations (scan, revert) itself.

const WORKER_PKG = '@dcl-creator-hub/optimizer-worker';
const WORKER_BIN = 'optimizer-worker';

// One run at a time, app-wide. The modal disables its buttons while a run is in flight, but the
// IPC handlers are open to any renderer call; two runs (or a run and a revert) on the same scene
// would race on the backup, the manifest and the GLB writes.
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

// How much of the worker's stderr to put in front of the user. Native module loaders print a
// long "possible solutions" block after the line that matters, so the tail is what carries the
// reason; the full text goes to the log either way.
const STDERR_TAIL_LINES = 10;

// A worker that dies before `main()` gets to run — a native module that fails to load, an OOM
// kill — writes no error line, so all `exitError` says is "exited with code=1". That is not
// enough to diagnose anything from a bug report, and the reason is sitting on stderr.
function describeExit(exitError: Error, stderr: Buffer): string {
  const text = stderr.toString('utf8').trim();
  if (!text) return exitError.message;
  log.error(`[Optimizer] worker stderr:\n${text}`);
  const tail = text.split(/\r?\n/).slice(-STDERR_TAIL_LINES).join('\n');
  return `${exitError.message}\n${tail}`;
}

// Runs one job in the worker and hands back the message that carries its outcome (`pick`).
async function runJob<T>(
  job: OptimizeWorkerJob,
  pick: (message: OptimizeWorkerMessage) => T | undefined,
  onProgress?: (progress: Omit<OptimizeProgress, 'path'>) => void,
  timeoutMs?: number,
): Promise<T> {
  const info = await getToolsInfo();
  if (info.status !== 'ready') throw new Error('The optimizer tools are not installed yet.');
  await ensureWorkerPackage({
    toolsDir: getToolsDir(),
    pkg: WORKER_PKG,
    bin: WORKER_BIN,
    bundle: 'optimizer-worker.js',
  });

  // The toolchain is built for real Node's ABI. `resolveNodeRuntime` falls back to running the
  // script on Electron when no Node binary is found, and sharp has no prebuilt binary for that
  // ABI — the run would die deep inside the worker on a native load error that says nothing
  // about the cause.
  if (resolveNodeRuntime().source === 'electron') {
    throw new Error('Could not find the Node runtime the optimizer needs to run.');
  }

  const toolsDir = getToolsDir();
  const child = runBin(WORKER_PKG, WORKER_BIN, {
    workspace: toolsDir,
    cwd: toolsDir,
    env: { OPTIMIZER_JOB: JSON.stringify(job) },
  });

  // Progress has to reach the renderer while the run is still going, so it is read off the live
  // stream. The OUTCOME is not: `bin`'s own 'exit' handler calls cleanup(), which does
  // `stdout.removeAllListeners('data')` — and Node documents that 'exit' can fire before the
  // child's stdio has drained. Any chunk still in the pipe is then dropped, which turns a run
  // that finished fine into "exited without a result". So the result/error line is parsed from
  // the COMPLETE buffer instead: wait() resolves with it, and StreamError carries it on failure.
  const live = createWorkerOutputReader({
    onLog: line => log.info(`[Optimizer] ${line}`),
    onMessage: message => {
      if (message.type === 'progress') onProgress?.(message.progress);
    },
  });
  child.process.stdout?.on('data', (chunk: Buffer) => live.push(chunk));

  let stdout: Buffer;
  let stderr: Buffer = Buffer.alloc(0);
  let exitError: Error | null = null;
  let timedOut = false;
  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        void child.kill();
      }, timeoutMs)
    : undefined;
  try {
    stdout = await child.wait();
  } catch (error) {
    stdout = error instanceof StreamError ? error.stdout : Buffer.alloc(0);
    stderr = error instanceof StreamError ? error.stderr : Buffer.alloc(0);
    exitError = error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new Error('The optimizer worker took too long and was stopped.');

  let result: T | undefined;
  let failure: string | null = null;
  const outcome = createWorkerOutputReader({
    onMessage: message => {
      if (message.type === 'error') failure = message.message;
      else result = pick(message) ?? result;
    },
  });
  outcome.push(stdout);
  outcome.flush();

  // The worker's own error line says more than "exited with code 1", so it wins.
  if (failure) throw new Error(failure);
  if (exitError) throw new Error(describeExit(exitError, stderr));
  if (result === undefined) throw new Error('The optimizer worker exited without a result.');
  return result;
}

function runWorker(projectPath: string, options: OptimizeOptions): Promise<OptimizeResult> {
  return runJob(
    { command: 'run', projectPath, options },
    message => (message.type === 'result' ? message.result : undefined),
    progress => emitProgress(projectPath, progress),
  );
}

// A resize has no progress to show and the import dialog stays open until it answers, so a worker
// that hangs is stopped. An optimization is not: it reports its progress and can be long.
const RESIZE_TIMEOUT_MS = 3 * 60_000;

async function ensureTools(): Promise<void> {
  if ((await getToolsInfo()).status === 'ready') return;
  await installToolchain(message => log.info(`[Optimizer] ${message}`));
}

/**
 * Resizes textures for the import dialog with the optimizer's toolchain, which is downloaded
 * first when it is not there yet. The textures go through a folder of their own, so this needs no
 * project and can run beside an optimization.
 */
export async function resizeTextures(textures: TextureResizeRequest[]): Promise<Uint8Array[]> {
  assertResizeRequest(textures);
  if (textures.length === 0) return [];
  await ensureTools();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'creator-hub-textures-'));
  try {
    const files = textures.map((_, index) => `texture-${index}`);
    await Promise.all(
      textures.map(({ data }, index) => fs.writeFile(path.join(dir, files[index]), data)),
    );
    await runJob(
      {
        command: 'resize',
        dir,
        textures: textures.map(({ width, height, alpha }, index) => ({
          file: files[index],
          width,
          height,
          alpha,
        })),
      },
      message => (message.type === 'resized' ? message.count : undefined),
      undefined,
      RESIZE_TIMEOUT_MS,
    );
    return await Promise.all(
      files.map(async file => new Uint8Array(await fs.readFile(path.join(dir, `${file}.resized`)))),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function revert(projectPath: string): Promise<{ restored: number }> {
  return exclusive('revert', async () => {
    const manifest = await loadManifest(projectPath);
    if (!manifest) return { restored: 0 };
    const restored = await revertFromManifest(projectPath, manifest);
    return { restored };
  });
}
