import path from 'node:path';

import { watch, type FSWatcher } from 'chokidar';
import log from 'electron-log/main';

import {
  PROJECT_ASSETS_CHANGED_EVENT,
  PROJECT_SCENE_SAVED_EVENT,
  type ProjectAssetsChangedEvent,
  type ProjectSceneSavedEvent,
} from '/shared/types/ipc';

import { MAIN_WINDOW_ID } from '../main-window-id';
import { deleteUnusedBlocksFiles, restoreBlocksFiles } from './blocks-files';
import { getWindow } from './window';

/**
 * Watches a project for files added, changed, or removed on disk from OUTSIDE the editor —
 * e.g. the user drops a `.glb` into a folder from Finder, or the AI assistant writes
 * `design/gdd.md` — and nudges the renderer to re-list the inspector's Local Assets panel
 * (#512). In-app imports already go through the storage RPC, so this only closes the
 * filesystem gap the manual "Refresh assets" button used to cover.
 *
 * One watcher per open project path, started when the editor opens a project and stopped
 * when it closes (or on app quit via {@link stopAllProjectWatchers}). The signal names the
 * changed files but carries no content — the inspector re-lists the project itself — so a
 * lost event just means the next change reports again.
 */

// The inspector reads the contents of files with these extensions (models, textures, media),
// so an edit to one in place must drop what it read. Mirrors the asset-catalog extension
// filter (packages/inspector/src/lib/data-layer/host/fs-utils.ts `EXTENSIONS`) minus the
// code files; kept in sync by hand, since the two packages share no module.
const MEDIA_EXTENSIONS = [
  '.glb',
  '.gltf',
  '.png',
  '.jpg',
  '.jpeg',
  '.composite',
  '.composite.bin',
  '.mp3',
  '.ogg',
  '.wav',
  '.mp4',
];

// The catalog also lists these under `assets/`, so an edit there still re-lists it, as before.
const ASSET_CODE_EXTENSIONS = ['.json', '.ts', '.tsx'];

// Dot files the panel lists; every other dot file or folder is hidden. Mirrors
// packages/inspector/src/lib/logic/project-files.ts `HIDDEN_PROJECT_PATTERNS`.
const LISTED_DOT_FILES = ['.dclignore', '.gitignore'];

// Directories never worth walking: huge (node_modules) or editor/build output. Skipping
// them at the watcher keeps the watch cheap and, crucially, stops chokidar descending
// node_modules. Matched against path segments RELATIVE to the project root, so a project
// that itself lives under a folder named e.g. `dist` is not self-ignored.
const IGNORED_DIRS = ['node_modules', '.git', 'dist', 'bin', 'coverage', '.editor'];

// Collapse a burst of changes (a multi-file drop, or a folder copy) into one refresh.
const DEBOUNCE_MS = 400;

type Watch = {
  watcher: FSWatcher;
  timer?: ReturnType<typeof setTimeout>;
  /** Project-relative paths changed since the last event. */
  changed: Set<string>;
};

const watches: Map<string, Watch> = new Map();

const normalize = (p: string) => p.replace(/\\/g, '/');

export type WatchEvent = 'add' | 'change' | 'unlink';

/**
 * Does this change alter what the Local Assets panel shows? A file added or removed does when
 * the panel lists it: anything in the project but dot files (`.dclignore` and `.gitignore`
 * excepted), dot folders, `node_modules` and the top-level `bin`. An edit in place only does
 * for `.dclignore` (it decides which files show greyed) and for files whose contents the
 * inspector reads, so saving a script from the code editor does not re-list the project.
 *
 * Never for state the editor writes itself — the scene graph autosave (`assets/scene/**`,
 * `*.crdt`) and `entity-names.ts`: without that exclusion the inspector's ~100ms
 * `main.composite` autosave would retrigger the listing on every edit.
 *
 * Exported for unit testing.
 */
export function isListedChange(root: string, changed: string, event: WatchEvent): boolean {
  const rel = normalize(path.relative(root, changed)).toLowerCase();
  if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel)) return false;
  const segments = rel.split('/');
  const name = segments[segments.length - 1];
  if (segments.slice(0, -1).some(segment => segment.startsWith('.'))) return false;
  if (name.startsWith('.') && !LISTED_DOT_FILES.includes(name)) return false;
  if (segments.includes('node_modules') || segments[0] === 'bin') return false;
  if (rel.startsWith('assets/scene/')) return false;
  if (rel.endsWith('.crdt') || name === 'entity-names.ts') return false;
  if (event !== 'change') return true;
  if (name === '.dclignore') return true;
  if (MEDIA_EXTENSIONS.some(ext => rel.endsWith(ext))) return true;
  return rel.startsWith('assets/') && ASSET_CODE_EXTENSIONS.some(ext => rel.endsWith(ext));
}

/**
 * Is this a file the editor's scene save writes: the composite the data layer dumps on
 * every edit, or `scene.json` (scene settings)?
 *
 * Exported for unit testing.
 */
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
  // Idempotent: a StrictMode remount (or a duplicate start) reuses the running watcher
  // instead of stacking a second one on the same tree.
  if (watches.has(projectPath)) return;

  // A deploy that crashed may have left block files out of what the realm serves.
  restoreBlocksFiles(projectPath);
  // The editor is opening: no undo history yet that could bring an old block back.
  try {
    deleteUnusedBlocksFiles(projectPath);
  } catch (error) {
    log.warn('[ProjectWatcher] Could not delete the unused Blocks files', error);
  }

  const ignored = (candidate: string) => {
    const rel = normalize(path.relative(projectPath, candidate));
    if (rel === '') return false;
    return rel.split('/').some(seg => IGNORED_DIRS.includes(seg));
  };

  const watcher = watch(projectPath, {
    ignored,
    // React only to changes after we start, not the initial tree walk.
    ignoreInitial: true,
    // A large model copy lands in chunks; wait for the size to settle so we fire once the
    // file is fully written, not mid-copy.
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
  });

  const entry: Watch = { watcher, changed: new Set() };
  watches.set(projectPath, entry);

  const onChange = (event: WatchEvent) => (changed: string) => {
    if (isSceneSaveFile(projectPath, changed)) {
      // Not debounced: `awaitWriteFinish` already holds the event until the writes stop.
      const payload: ProjectSceneSavedEvent = { path: projectPath };
      sendToMainWindow(PROJECT_SCENE_SAVED_EVENT, payload);
      return;
    }
    if (!isListedChange(projectPath, changed, event)) return;
    // Named so the inspector can drop what it read from these files before (the project
    // itself is re-listed whole).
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
    .on('add', onChange('add'))
    .on('change', onChange('change'))
    .on('unlink', onChange('unlink'))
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
