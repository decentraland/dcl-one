import path from 'node:path';

import { watch, type FSWatcher } from 'chokidar';
import log from 'electron-log/main';

import {
  PROJECT_ASSETS_CHANGED_EVENT,
  PROJECT_SCENE_SAVED_EVENT,
  type ProjectAssetsChangedEvent,
  type ProjectSceneSavedEvent,
} from '/shared/types/ipc';

import { MAIN_WINDOW_ID } from '../mainWindow';
import { getWindow } from './window';

// Mirrors the inspector's asset-catalog extension filter
// (packages/inspector/src/lib/data-layer/host/fs-utils.ts `EXTENSIONS`). The catalog only
// lists files under `assets/` whose extension is one of these, so only a change to one of
// them can change what the panel shows. Kept in sync by hand — the two packages share no
// module.
const ASSET_EXTENSIONS = [
  '.glb',
  '.gltf',
  '.png',
  '.jpg',
  '.jpeg',
  '.composite',
  '.composite.bin',
  '.json',
  '.mp3',
  '.ogg',
  '.wav',
  '.mp4',
  '.ts',
  '.tsx',
];

// Directories never worth walking: huge (node_modules) or editor/build output. Skipping
// them at the watcher keeps the watch cheap and, crucially, stops chokidar descending
// node_modules. Matched against path segments RELATIVE to the project root, so a project
// that itself lives under a folder named e.g. `dist` is not self-ignored.
const IGNORED_DIRS = ['node_modules', '.git', 'dist', 'bin', 'coverage', '.editor'];

const DEBOUNCE_MS = 400;

type Watch = {
  watcher: FSWatcher;
  timer?: ReturnType<typeof setTimeout>;
  changed: Set<string>;
};

const watches: Map<string, Watch> = new Map();

const normalize = (p: string) => p.replace(/\\/g, '/');

export function isCatalogAsset(root: string, changed: string): boolean {
  const rel = normalize(path.relative(root, changed)).toLowerCase();
  if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel)) return false;
  if (!rel.startsWith('assets/')) return false;
  if (rel.startsWith('assets/scene/')) return false;
  if (rel.endsWith('.crdt') || rel.endsWith('/entity-names.ts') || rel === 'entity-names.ts') {
    return false;
  }
  return ASSET_EXTENSIONS.some(ext => rel.endsWith(ext));
}

export function isSceneSaveFile(root: string, changed: string): boolean {
  const rel = normalize(path.relative(root, changed)).toLowerCase();
  return rel === 'scene.json' || (rel.startsWith('assets/scene/') && rel.endsWith('.composite'));
}

function sendToMainWindow(channel: string, payload: unknown): void {
  const window = getWindow(MAIN_WINDOW_ID);
  if (!window || window.isDestroyed()) return;
  window.webContents.send(channel, payload);
}

export function startProjectWatcher(projectPath: string): void {
  if (watches.has(projectPath)) return;

  const ignored = (candidate: string) => {
    const rel = normalize(path.relative(projectPath, candidate));
    if (rel === '') return false;
    return rel.split('/').some(seg => IGNORED_DIRS.includes(seg));
  };

  const watcher = watch(projectPath, {
    ignored,
    ignoreInitial: true,
    // A large model copy lands in chunks; wait for the size to settle so we fire once the
    // file is fully written, not mid-copy.
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
  });

  const entry: Watch = { watcher, changed: new Set() };
  watches.set(projectPath, entry);

  const onChange = (changed: string) => {
    if (isSceneSaveFile(projectPath, changed)) {
      const payload: ProjectSceneSavedEvent = { path: projectPath };
      sendToMainWindow(PROJECT_SCENE_SAVED_EVENT, payload);
      return;
    }
    if (!isCatalogAsset(projectPath, changed)) return;
    entry.changed.add(normalize(path.relative(projectPath, changed)));
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const files = [...entry.changed];
      entry.changed.clear();
      const payload: ProjectAssetsChangedEvent = { path: projectPath, files };
      sendToMainWindow(PROJECT_ASSETS_CHANGED_EVENT, payload);
    }, DEBOUNCE_MS);
  };

  watcher
    .on('add', onChange)
    .on('change', onChange)
    .on('unlink', onChange)
    .on('error', err => log.warn(`[ProjectWatcher] ${projectPath}:`, err));

  log.info(`[ProjectWatcher] Watching ${projectPath}`);
}

export async function stopProjectWatcher(projectPath: string): Promise<void> {
  const entry = watches.get(projectPath);
  if (!entry) return;
  watches.delete(projectPath);
  if (entry.timer) clearTimeout(entry.timer);
  await entry.watcher.close().catch(() => {});
}

export async function stopAllProjectWatchers(): Promise<void> {
  await Promise.all([...watches.keys()].map(stopProjectWatcher));
}
