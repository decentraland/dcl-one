import { useSyncExternalStore } from 'react';
import type { Entity } from '@dcl/ecs';
import { getCodeParser } from '../../../lib/logic/code-parser';
import { markOwnWrite } from '../../../lib/logic/own-writes';
import { getStorage } from '../../../lib/data-layer/client/storage';
import type { Storage } from '../../../lib/logic/storage/types';
import { store as reduxStore } from '../../../redux/store';
import {
  getSelectedNodes,
  remapNodeIds,
  resetNodeState,
  selectNodes,
} from '../../../redux/ui-designer';
import {
  DEFAULT_SCREEN_INSET,
  generateRootComponent,
  generateUiIndex,
  isGeneratedUiIndex,
  readRootInsets,
  SETUP_GUIS,
  type UiScreenInset,
} from './aggregator';
import { type CodeAction, migrateActionsToArgsObject, readActions } from './actions';
import {
  type BindingSurface,
  type BindVariable,
  buildResolveMap,
  extractBindingSurface,
} from './bindings';
import { collectNamedImports, importsFile, resolveModuleCandidates } from './imports';
import { readStateVariables } from './state-convention';
import { type PropVar, readPropsVariables } from './props-convention';
import { referencesRoot, renameComponentRefEdits } from './component-graph';
import { hasComponentMarker } from './component-marker';
import { applyEdits, type Edit } from './emit-adapter';
import { formatUiSource } from './formatting';
import { codeToUINodes, findComponentIdSpan } from './parse-adapter';
import { toComponentName, uniqueFileName } from './root-naming';
import type { CodeUINode, ParsedUI } from './types';
import { discoverUiFiles, type UiFile, uiFilesKey } from './ui-files';

export interface CodeRoot {
  name: string;
  filename: string;
  topLevel: boolean;
  screenInset: UiScreenInset;
}

export interface ResolvedComponent {
  parsed: ParsedUI | null;
  resolveMap: Record<string, string>;
  props: PropVar[];
}

export interface CodeState {
  filename: string | null;
  source: string;
  parsed: ParsedUI | null;
  roots: CodeRoot[];
  /** react-ecs files outside the managed `src/ui/<Name>.tsx` roots; see `ui-files.ts`. */
  uiFiles: UiFile[];
  /** The scene has more `.tsx` files than a scan reads, so `uiFiles` may miss some. */
  uiFilesTruncated: boolean;
  componentTrees: Record<string, ResolvedComponent | null>;
  bindingSurface: BindingSurface;
  actions: CodeAction[];
  program: unknown;
  error: string | null;
  emptyRoot: boolean;
  parsing: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export let state: CodeState = {
  filename: null,
  source: '',
  parsed: null,
  roots: [],
  uiFiles: [],
  uiFilesTruncated: false,
  componentTrees: {},
  bindingSurface: { variables: [], actions: [] },
  actions: [],
  program: undefined,
  error: null,
  emptyRoot: false,
  parsing: false,
  canUndo: false,
  canRedo: false,
};

export const listeners = new Set<() => void>();

export let lastComments: unknown[] = [];

export function set(next: Partial<CodeState>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSnapshot(): CodeState {
  return state;
}

export function useCodeState(): CodeState {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export const UI_DIR = 'src/ui';
export const UI_INDEX = 'src/ui/index.tsx';
export const UI_INTERACTION = 'src/ui/interaction.tsx';
export const UI_PLATFORM = 'src/ui/platform.tsx';
export const UI_HELPERS = new Set([UI_INTERACTION, UI_PLATFORM]);
export const SCENE_ENTRY = 'src/index.ts';
export const LEGACY_UI_FILE = 'src/ui.tsx';
export const TSX = '.tsx';

export function decodeUtf8(bytes: unknown): string {
  if (!bytes) return '';
  try {
    return new TextDecoder().decode(bytes as Uint8Array);
  } catch {
    return '';
  }
}

export function warnNoStorage(op: string, path: string): void {
  console.warn(`[code-mode] cannot ${op} ${path}: no scene storage on this data layer`);
}

export async function writeToDisk(path: string, source: string): Promise<void> {
  const storage = getStorage();
  if (!storage) {
    warnNoStorage('write', path);
    return;
  }
  markOwnWrite(path);
  try {
    await storage.writeFile(path, new TextEncoder().encode(source) as unknown as Buffer);
  } catch (e) {
    console.error('[code-mode] failed to write', path, e);
  }
}

export async function readFromDisk(path: string): Promise<string> {
  const storage = getStorage();
  if (!storage) {
    warnNoStorage('read', path);
    return '';
  }
  try {
    return decodeUtf8(await storage.readFile(path));
  } catch {
    return '';
  }
}

export function buildBindingSurface(
  program: unknown,
  comments: unknown,
  source: string,
  componentName?: string,
): BindingSurface {
  const markers = extractBindingSurface(program as any, comments as any, source);
  const stateVars: BindVariable[] = readStateVariables(program as any).map(v => ({
    name: v.name,
    type: v.type,
    expr: `state.${v.name}`,
    value: v.value,
  }));
  const seenState = new Set(stateVars.map(v => v.name));
  const propVars: BindVariable[] = componentName
    ? readPropsVariables(program as any, componentName)
        .filter(v => !seenState.has(v.name))
        .map(v => ({ name: v.name, type: v.type, expr: `props.${v.name}` }))
    : [];
  const seen = new Set([...stateVars, ...propVars].map(v => v.name));
  const variables = [
    ...stateVars,
    ...propVars,
    ...markers.variables.filter(v => !seen.has(v.name)),
  ];
  return { variables, actions: markers.actions };
}

export function callbackVars(variables: BindVariable[]): BindVariable[] {
  return variables;
}

export function isCurrentParse(filename: string, source: string): boolean {
  return state.filename === filename && state.source === source;
}

export const importSurfaceCache = new Map<string, { content: string; surface: BindVariable[] }>();

export async function resolveModulePath(
  activeFilename: string,
  spec: string,
): Promise<string | null> {
  const candidates = resolveModuleCandidates(activeFilename, spec);
  if (!candidates) return null;
  const storage = getStorage();
  if (!storage) return null;
  for (const c of candidates) {
    try {
      if (await storage.exists(c)) return c;
    } catch {
      continue;
    }
  }
  return null;
}

export async function loadImportedBindSurface(path: string): Promise<BindVariable[]> {
  const source = await readFromDisk(path);
  if (!source) return [];
  const cached = importSurfaceCache.get(path);
  if (cached && cached.content === source) return cached.surface;
  const parser = getCodeParser();
  if (!parser) return cached?.surface ?? [];
  try {
    const result = await parser.parse(path, source);
    if (result.errors && result.errors.length > 0) return cached?.surface ?? [];
    const surface = extractBindingSurface(
      result.program as any,
      result.comments as any,
      source,
    ).variables;
    importSurfaceCache.set(path, { content: source, surface });
    return surface;
  } catch {
    return cached?.surface ?? [];
  }
}

export async function resolveImportedVariables(
  program: unknown,
  activeFilename: string,
): Promise<BindVariable[]> {
  const out: BindVariable[] = [];
  for (const imp of collectNamedImports(program as any)) {
    const path = await resolveModulePath(activeFilename, imp.from);
    if (!path || path === activeFilename) continue;
    const exported = await loadImportedBindSurface(path);
    if (!exported.length) continue;
    const byName = new Map(exported.map(v => [v.name, v]));
    for (const s of imp.specifiers) {
      const v = byName.get(s.imported);
      if (v) out.push({ name: s.local, type: v.type, expr: s.local, imported: path });
    }
  }
  return out;
}

export async function augmentWithImports(
  filename: string,
  source: string,
  program: unknown,
  comments: unknown,
): Promise<void> {
  const imported = await resolveImportedVariables(program, filename);
  if (!imported.length) return;
  if (!isCurrentParse(filename, source)) return;
  const local = state.bindingSurface.variables;
  const seen = new Set(local.map(v => v.name));
  const variables = [...local, ...imported.filter(v => !seen.has(v.name))];
  const bindingSurface: BindingSurface = { variables, actions: state.bindingSurface.actions };
  const actions = readActions(program as any, comments as any, source, callbackVars(variables));
  set({ bindingSurface, actions });
}

export const componentTreeCache = new Map<
  string,
  { content: string; resolved: ResolvedComponent | null }
>();

export function collectRefNames(node: CodeUINode | undefined, out: Set<string>): void {
  if (!node) return;
  if (node.componentRef) out.add(node.componentRef.name);
  for (const child of node.children) collectRefNames(child, out);
}

export async function resolveComponentTree(name: string): Promise<ResolvedComponent | null> {
  const root = state.roots.find(r => r.name === name);
  if (!root) return null;
  const source =
    root.filename === state.filename ? state.source : await readFromDisk(root.filename);
  if (!source) return null;
  const cached = componentTreeCache.get(root.filename);
  if (cached && cached.content === source) return cached.resolved;
  const parser = getCodeParser();
  if (!parser) return cached?.resolved ?? null;
  try {
    const result = await parser.parse(root.filename, source);
    if (result.errors && result.errors.length > 0) return cached?.resolved ?? null;
    const knownComponents = state.roots.map(r => r.name).filter(n => n !== name);
    const parsed = codeToUINodes(result.program as any, source, {
      componentName: name,
      knownComponents,
    });
    const surface = buildBindingSurface(result.program, result.comments, source);
    const resolved: ResolvedComponent = {
      parsed,
      resolveMap: buildResolveMap(surface.variables),
      props: readPropsVariables(result.program as any, name),
    };
    componentTreeCache.set(root.filename, { content: source, resolved });
    return resolved;
  } catch {
    return cached?.resolved ?? null;
  }
}

export async function augmentComponentRefs(filename: string, source: string): Promise<void> {
  const names = new Set<string>();
  collectRefNames(state.parsed?.root, names);
  const entries: [string, ResolvedComponent | null][] = [];
  for (const name of names) entries.push([name, await resolveComponentTree(name)]);
  if (!isCurrentParse(filename, source)) return;
  const cur = state.componentTrees;
  const same =
    Object.keys(cur).length === entries.length && entries.every(([k, v]) => cur[k] === v);
  if (!same) set({ componentTrees: Object.fromEntries(entries) });
}

export function pathToNode(root: CodeUINode, entityId: number): number[] | null {
  if ((root.entity as unknown as number) === entityId) return [];
  for (let i = 0; i < root.children.length; i++) {
    const sub = pathToNode(root.children[i], entityId);
    if (sub) return [i, ...sub];
  }
  return null;
}

export function nodeAtPath(root: CodeUINode, path: number[]): CodeUINode | undefined {
  let node: CodeUINode | undefined = root;
  for (const i of path) node = node?.children[i];
  return node;
}

export function reanchorNodeState(prev: ParsedUI | null, next: ParsedUI | null): void {
  if (!prev?.root || !next?.root) return;

  const mapping: Record<number, number> = {};
  const walk = (node: CodeUINode, path: number[]): void => {
    const target = nodeAtPath(next.root, path);
    if (target && target.type === node.type) {
      mapping[node.entity as unknown as number] = target.entity as unknown as number;
    }
    node.children.forEach((child, i) => walk(child, [...path, i]));
  };
  walk(prev.root, []);
  reduxStore.dispatch(remapNodeIds({ mapping }));

  const selected = getSelectedNodes(reduxStore.getState() as never);
  if (selected.length === 0) return;
  let changed = false;
  const reanchored: Entity[] = [];
  for (const entity of selected) {
    const id = entity as unknown as number;
    if (!pathToNode(prev.root, id)) {
      reanchored.push(entity);
      continue;
    }
    const mapped = mapping[id];
    if (mapped === undefined) {
      changed = true;
      continue;
    }
    if (mapped !== id) changed = true;
    reanchored.push(mapped as unknown as Entity);
  }
  if (changed) reduxStore.dispatch(selectNodes({ nodes: reanchored }));
}

export async function loadAndParse(
  filename: string,
  source: string,
  opts: { persist?: boolean } = {},
): Promise<void> {
  const parser = getCodeParser();
  if (!parser) {
    set({
      filename,
      source,
      parsing: false,
      error: 'Code parser unavailable (Creator Hub / Electron only)',
    });
    return;
  }
  set({ parsing: true });
  try {
    const result = await parser.parse(filename, source);
    if (result.errors && result.errors.length > 0) {
      set({ filename, parsing: false, error: 'Syntax error — change not saved' });
      return;
    }
    const program = result.program as Parameters<typeof codeToUINodes>[0];
    const activeName = state.roots.find(r => r.filename === filename)?.name;
    const knownComponents = state.roots.map(r => r.name).filter(n => n !== activeName);
    if (activeName && opts.persist !== false) {
      const migration = migrateActionsToArgsObject(
        program as any,
        result.comments as any,
        source,
        activeName,
      );
      if (migration.length > 0) {
        await loadAndParse(filename, applyEdits(source, migration), opts);
        return;
      }
    }
    const parsed = codeToUINodes(program, source, { knownComponents });
    lastComments = (result.comments as unknown[]) ?? [];
    const bindingSurface = buildBindingSurface(program, result.comments as any, source, activeName);
    const actions = readActions(
      program as any,
      result.comments as any,
      source,
      callbackVars(bindingSurface.variables),
    );
    const sameFile = state.filename === filename;
    const prevParsed = state.parsed;
    const emptyRoot = !parsed && !!activeName && findComponentIdSpan(program, activeName) !== null;
    set({
      filename,
      source,
      parsing: false,
      parsed: parsed ?? (emptyRoot ? null : state.parsed),
      bindingSurface,
      actions,
      program,
      error: parsed || emptyRoot ? null : 'This file does not follow the UI Designer convention',
      emptyRoot,
    });
    if (sameFile && parsed) reanchorNodeState(prevParsed, parsed);
    else if (!sameFile) reduxStore.dispatch(resetNodeState());
    publishHistory();
    void augmentWithImports(filename, source, program, result.comments);
    void augmentComponentRefs(filename, source);
    if (opts.persist !== false) {
      pendingWrites++;
      void writeToDisk(filename, source).finally(() => {
        pendingWrites--;
      });
    }
  } catch (e) {
    set({ parsing: false, error: e instanceof Error ? e.message : String(e) });
  }
}

export let opQueue: Promise<unknown> = Promise.resolve();

export function exclusive<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args: A) => {
    const run = opQueue.then(() => fn(...args));
    opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export const UNDO_CAP = 100;
export const undoStacks = new Map<string, string[]>();
export const redoStacks = new Map<string, string[]>();

export function publishHistory(): void {
  const file = state.filename;
  const canUndo = !!file && (undoStacks.get(file)?.length ?? 0) > 0;
  const canRedo = !!file && (redoStacks.get(file)?.length ?? 0) > 0;
  if (canUndo !== state.canUndo || canRedo !== state.canRedo) set({ canUndo, canRedo });
}

export function pushUndoSnapshot(filename: string, source: string): void {
  const stack = undoStacks.get(filename) ?? [];
  stack.push(source);
  if (stack.length > UNDO_CAP) stack.shift();
  undoStacks.set(filename, stack);
  redoStacks.delete(filename);
  publishHistory();
}

export function clearHistory(filename: string): void {
  undoStacks.delete(filename);
  redoStacks.delete(filename);
  publishHistory();
}

export async function undoCodeUnlocked(): Promise<boolean> {
  const file = state.filename;
  if (!file) return false;
  const stack = undoStacks.get(file);
  const prev = stack?.pop();
  if (prev === undefined) return false;
  const redo = redoStacks.get(file) ?? [];
  redo.push(state.source);
  redoStacks.set(file, redo);
  await loadAndParse(file, prev);
  publishHistory();
  return true;
}

export async function redoCodeUnlocked(): Promise<boolean> {
  const file = state.filename;
  if (!file) return false;
  const stack = redoStacks.get(file);
  const next = stack?.pop();
  if (next === undefined) return false;
  const undo = undoStacks.get(file) ?? [];
  undo.push(state.source);
  undoStacks.set(file, undo);
  await loadAndParse(file, next);
  publishHistory();
  return true;
}

export async function formatActiveFile(): Promise<void> {
  const file = state.filename;
  if (!file || !state.source || state.error) return;
  const formatted = await formatUiSource(state.source);
  if (formatted === state.source) return;
  await loadAndParse(file, formatted);
}

export async function applySourceEdits(
  edits: Edit[],
  opts: { format?: boolean } = {},
): Promise<string> {
  const file = state.filename;
  if (!file) return state.source;
  const next = applyEdits(state.source, edits);
  pushUndoSnapshot(file, state.source);
  await loadAndParse(file, next);
  if (state.source !== next) {
    undoStacks.get(file)?.pop();
    publishHistory();
    return next;
  }
  if (opts.format !== false) await formatActiveFile();
  return next;
}

export const rootsKey = (rs: readonly CodeRoot[]): string =>
  rs.map(r => `${r.filename}:${r.topLevel ? 1 : 0}:${r.screenInset}`).join('|');

export async function refreshRoots(): Promise<CodeRoot[]> {
  const storage = getStorage();
  if (!storage) {
    if (state.roots.length) set({ roots: [] });
    return [];
  }
  let entries: { name: string; isDirectory: boolean }[] = [];
  try {
    entries = await storage.list(UI_DIR);
  } catch {
    entries = [];
  }
  const prev = new Map(state.roots.map(r => [r.filename, r]));
  let aggregatorInsets: Record<string, UiScreenInset> | undefined;
  const roots: CodeRoot[] = [];
  for (const e of entries) {
    if (e.isDirectory || !e.name.endsWith(TSX) || e.name === 'index.tsx') continue;
    if (UI_HELPERS.has(`${UI_DIR}/${e.name}`)) continue;
    const name = e.name.slice(0, -TSX.length);
    if (toComponentName(name) !== name) continue;
    const filename = `${UI_DIR}/${e.name}`;
    const existing = prev.get(filename);
    const topLevel = existing
      ? existing.topLevel
      : !hasComponentMarker(await readFromDisk(filename));
    const screenInset =
      existing?.screenInset ??
      (aggregatorInsets ??= readRootInsets(await readFromDisk(UI_INDEX)))[name] ??
      DEFAULT_SCREEN_INSET;
    roots.push({ name, filename, topLevel, screenInset });
  }
  roots.sort((a, b) => a.name.localeCompare(b.name));
  if (rootsKey(roots) !== rootsKey(state.roots)) {
    const managed = new Set(roots.map(r => r.filename));
    set({ roots, uiFiles: state.uiFiles.filter(f => !managed.has(f.filename)) });
  }
  return roots;
}

export const UI_INDEX_BACKUP = `${UI_INDEX}.bak`;

/** List the react-ecs files the editor doesn't manage. Call after `refreshRoots`, which says which ones it does. */
export async function refreshUiFiles(): Promise<UiFile[]> {
  const storage = getStorage();
  if (!storage) {
    if (state.uiFiles.length || state.uiFilesTruncated) {
      set({ uiFiles: [], uiFilesTruncated: false });
    }
    return [];
  }
  const { files, truncated } = await discoverUiFiles(storage, (filename, source) => {
    if (UI_HELPERS.has(filename)) return true;
    return filename === UI_INDEX && isGeneratedUiIndex(source);
  });
  // Read after the scan: a root made while it ran must not also be listed as a file.
  const managed = new Set(state.roots.map(r => r.filename));
  const next = files.filter(
    f => !managed.has(f.filename) && !(f.filename === UI_INDEX && managed.size > 0),
  );
  if (uiFilesKey(next) !== uiFilesKey(state.uiFiles) || truncated !== state.uiFilesTruncated) {
    set({ uiFiles: next, uiFilesTruncated: truncated });
  }
  return next;
}

/** The base names (no extension) of everything in `src/ui/` except `exceptFilename`: what a new root's file must not collide with. */
async function takenUiNames(exceptFilename?: string): Promise<string[]> {
  const names = state.roots.filter(r => r.filename !== exceptFilename).map(r => r.name);
  try {
    for (const e of (await getStorage()?.list(UI_DIR)) ?? []) {
      if (e.isDirectory || `${UI_DIR}/${e.name}` === exceptFilename) continue;
      names.push(e.name.replace(/\.[^.]*$/, ''));
    }
  } catch {
    return names;
  }
  return names;
}

/** Whether the scene has a `src/ui.tsx` of its own, which holds the `./ui` module path and usually the main UI renderer. */
export async function hasSceneUiModule(): Promise<boolean> {
  const storage = getStorage();
  if (!storage) return false;
  try {
    return (await readIfExists(storage, LEGACY_UI_FILE)).trim() !== '';
  } catch {
    // It is there and can't be read: not blank as far as anyone can tell.
    return true;
  }
}

/** The file's text, `''` when it does not exist. Throws when it exists and can't be read, which `readFromDisk` reports as `''` too: a caller about to delete or overwrite the file must tell the two apart. */
async function readIfExists(storage: Storage, path: string): Promise<string> {
  if (!(await storage.exists(path))) return '';
  return decodeUtf8(await storage.readFile(path));
}

let besideSceneUi: boolean | undefined;

export async function regenerateAggregator(roots: CodeRoot[]): Promise<void> {
  const top = roots.filter(r => r.topLevel);
  const storage = getStorage();
  if (!storage) return;
  const was = besideSceneUi;
  besideSceneUi = await hasSceneUiModule();
  const src = generateUiIndex(
    top.map(r => ({ component: r.name, from: `./${r.name}`, screenInset: r.screenInset })),
    { besideSceneUi },
  );
  let existing: string;
  try {
    existing = await readIfExists(storage, UI_INDEX);
  } catch {
    console.warn(`[code-mode] ${UI_INDEX} can't be read; left as it is`);
    return;
  }
  if (existing !== src) {
    if (!isGeneratedUiIndex(existing)) {
      // Someone wrote this `src/ui/index.tsx`; the aggregator needs its path, so their code is kept beside it.
      console.warn(
        `[code-mode] ${UI_INDEX} was written by hand; kept a copy at ${UI_INDEX_BACKUP}`,
      );
      await writeToDisk(UI_INDEX_BACKUP, existing);
    }
    await writeToDisk(UI_INDEX, src);
  }
  if (!besideSceneUi) await removeBlankSceneUiModule();
  // The aggregator changed form (`src/ui.tsx` appeared or went away), so the entry calls the wrong export.
  if (was !== undefined && was !== besideSceneUi) await ensureMainWired();
}

const SETUP_GUIS_IMPORT = './ui/index';
const SETUP_GUIS_IMPORT_LINE = new RegExp(
  `(^|\\n)import\\s*\\{\\s*${SETUP_GUIS}\\s*\\}\\s*from\\s*['"]\\./ui/index['"][^\\n]*\\n?`,
);
const SETUP_GUIS_CALL = new RegExp(`\\b${SETUP_GUIS}\\s*\\(\\s*\\)`);
const SETUP_GUIS_CALL_LINE = new RegExp(`(^|\\n)[ \\t]*${SETUP_GUIS}\\s*\\(\\s*\\)[^\\n]*`);
const SETUP_UI_CALL_LINE = /(^|\n)([ \t]*)setupUi\s*\(\s*\)[^\n]*/;
const MAIN_OPEN =
  /export\s+(?:async\s+)?function\s+main\s*\([^)]*\)\s*(?::[^{=]+?)?\{|export\s+const\s+main\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+?)?=>\s*\{/;

/** `source` with every comment blanked out, at the same length: a match in it is at the same place in `source`, and is code. */
export function maskComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match, literal) => (literal ? match : match.replace(/[^\n]/g, ' ')),
  );
}
const SETUP_UI_IMPORT = /import\s*\{([^}]*)\}\s*from\s*['"]\.\/ui['"][^\n]*\n?/;
// `export *` may re-export it from another module, which only that module can say.
const EXPORTS_SETUP_UI =
  /export\s+(?:async\s+)?function\s+setupUi\b|export\s+(?:const|let|var)\s+setupUi\b|export\s*\{[^}]*\bsetupUi\b[^}]*\}|export\s*\*/;

/**
 * The entry's `setupUi` import and call that the editor wired while the aggregator was `./ui`.
 * A `src/ui.tsx` that now holds that path without exporting `setupUi` leaves them unresolved, so
 * the import is dropped and the call becomes the `setupGuis()` call.
 */
export function retargetStaleSetupUi(source: string): string {
  const imported = SETUP_UI_IMPORT.exec(source);
  if (!imported) return source;
  const names = imported[1]
    .split(',')
    .map(n => n.trim())
    .filter(Boolean);
  if (!names.includes('setupUi')) return source;
  const rest = names.filter(n => n !== 'setupUi');
  const line = rest.length ? `import { ${rest.join(', ')} } from './ui'\n` : '';
  const next =
    source.slice(0, imported.index) + line + source.slice(imported.index + imported[0].length);
  const code = maskComments(next);
  const call = /\bsetupUi\s*\(\s*\)/.exec(code);
  if (!call) return next;
  if (!SETUP_GUIS_CALL.test(code)) {
    return `${next.slice(0, call.index)}${SETUP_GUIS}()${next.slice(call.index + call[0].length)}`;
  }
  const own = SETUP_UI_CALL_LINE.exec(code);
  return own ? next.slice(0, own.index) + next.slice(own.index + own[0].length) : next;
}

/** Call `setupGuis()` from the scene entry: after the scene's own `setupUi()` call, else first thing in `main`. The scene's `./ui` import and calls are left alone. */
export function wireSetupGuis(source: string): string {
  let next = source;
  const code = maskComments(source);
  if (!SETUP_GUIS_CALL.test(code)) {
    const own = SETUP_UI_CALL_LINE.exec(code);
    const main = own ? null : MAIN_OPEN.exec(code);
    if (own) {
      const at = own.index + own[0].length;
      next = `${next.slice(0, at)}\n${own[2]}${SETUP_GUIS}()${next.slice(at)}`;
    } else if (main) {
      const at = main.index + main[0].length;
      // A `main` written on one line has its body after the brace: the call gets a line of its own.
      const restOfLine = /^[^\n]*/.exec(code.slice(at))?.[0] ?? '';
      const after = restOfLine.trim() === '' ? '' : '\n';
      next = `${next.slice(0, at)}\n  ${SETUP_GUIS}()${after}${next.slice(at)}`;
    } else {
      return source;
    }
  }
  if (!SETUP_GUIS_IMPORT_LINE.test(next)) {
    next = `import { ${SETUP_GUIS} } from '${SETUP_GUIS_IMPORT}'\n${next}`;
  }
  return next;
}

/** Undo `wireSetupGuis`, for a scene whose `src/ui.tsx` is gone and whose aggregator exports `setupUi` again: its call becomes the `setupUi()` call, unless the scene already has one. */
export function unwireSetupGuis(source: string): string {
  const next = source.replace(SETUP_GUIS_IMPORT_LINE, '$1');
  return SETUP_UI_CALL_LINE.test(next)
    ? next.replace(SETUP_GUIS_CALL_LINE, '')
    : next.replace(SETUP_GUIS_CALL, 'setupUi()');
}

export async function ensureMainWired(): Promise<void> {
  const source = await readFromDisk(SCENE_ENTRY);
  if (!source) return;
  if (await hasSceneUiModule()) {
    const sceneUi = await readFromDisk(LEGACY_UI_FILE);
    // An unreadable `src/ui.tsx` says nothing about its exports: the scene's own import stays.
    const keepsSetupUi = !sceneUi || EXPORTS_SETUP_UI.test(maskComments(sceneUi));
    const wired = wireSetupGuis(keepsSetupUi ? source : retargetStaleSetupUi(source));
    if (!SETUP_GUIS_CALL.test(maskComments(wired))) {
      console.warn(
        `[code-mode] no \`main\` found in ${SCENE_ENTRY}; call ${SETUP_GUIS}() from './ui/index' there to show the editor's GUIs`,
      );
      return;
    }
    if (wired !== source) await writeToDisk(SCENE_ENTRY, wired);
    return;
  }
  let next = unwireSetupGuis(source);

  if (!/(^|\n)[ \t]*setupUi\s*\(\s*\)/.test(next)) {
    next = next.replace(/\/\/[ \t]*setupUi\s*\(\s*\)/, 'setupUi()');
  }
  const callsSetup = /(^|\n)[ \t]*setupUi\s*\(\s*\)/.test(next);
  const importsSetup = /import\s*\{[^}]*\bsetupUi\b[^}]*\}\s*from\s*['"]\.\/ui['"]/.test(next);
  if (callsSetup && !importsSetup) {
    next = `import { setupUi } from './ui'\n${next}`;
  }

  if (next !== source) await writeToDisk(SCENE_ENTRY, next);
}

/** A blank `src/ui.tsx` has nothing to keep and would shadow the aggregator as `./ui`, so it is removed. */
export async function removeBlankSceneUiModule(): Promise<void> {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (!(await storage.exists(LEGACY_UI_FILE))) return;
    if ((await readIfExists(storage, LEGACY_UI_FILE)).trim() !== '') return;
    await storage.delete(LEGACY_UI_FILE);
  } catch {
    return;
  }
}

export async function restoreOrphanedUiImport(): Promise<void> {
  const storage = getStorage();
  if (!storage) return;
  try {
    const entry = await readFromDisk(SCENE_ENTRY);
    if (!/from\s*['"]\.\/ui['"]/.test(entry)) return;
    if (await storage.exists(LEGACY_UI_FILE)) return;
    if (await storage.exists(UI_INDEX)) return;
    const backup = `${LEGACY_UI_FILE}.bak`;
    if (await storage.exists(backup)) {
      const content = await readFromDisk(backup);
      if (content.trim() !== '') {
        await writeToDisk(LEGACY_UI_FILE, content);
        return;
      }
    }
    await writeToDisk(UI_INDEX, generateUiIndex([]));
  } catch {
    return;
  }
}

export async function createRootUnlocked(desiredName?: string): Promise<string> {
  const name = uniqueFileName(toComponentName(desiredName ?? 'MainUI'), await takenUiNames());
  const filename = `${UI_DIR}/${name}${TSX}`;
  const source = generateRootComponent(name);
  await writeToDisk(filename, source);
  const roots = await refreshRoots();
  await regenerateAggregator(roots);
  await ensureMainWired();
  await loadAndParse(filename, source, { persist: false });
  return name;
}

export async function selectRootFile(filename: string): Promise<void> {
  const source = await readFromDisk(filename);
  if (!source) return;
  await loadAndParse(filename, source, { persist: false });
}

export interface Referrer {
  filename: string;
  /** A root's name, or a UI file's path below `src/`. */
  label: string;
  source: string;
  program: unknown;
}

/** The roots and UI files that use root `name`. */
export async function findReferrers(name: string, exceptFilename: string): Promise<Referrer[]> {
  const parser = getCodeParser();
  if (!parser) return [];
  const out: Referrer[] = [];
  const target = `${UI_DIR}/${name}${TSX}`;
  // A UI file outside the roots may have a component of its own by this name: only its import of the root's file counts.
  const candidates = [
    ...state.roots.map(r => ({ filename: r.filename, label: r.name, isRoot: true })),
    ...state.uiFiles.map(f => ({ filename: f.filename, label: f.label, isRoot: false })),
  ];
  for (const { filename, label, isRoot } of candidates) {
    if (filename === exceptFilename) continue;
    const source = filename === state.filename ? state.source : await readFromDisk(filename);
    if (!source) continue;
    try {
      const result = await parser.parse(filename, source);
      if (result.errors && result.errors.length > 0) continue;
      const refers = isRoot
        ? referencesRoot(result.program as any, name)
        : importsFile(result.program as any, filename, target);
      if (refers) out.push({ filename, label, source, program: result.program });
    } catch {
      continue;
    }
  }
  return out;
}

export async function removeRootUnlocked(filename: string): Promise<string[] | null> {
  const storage = getStorage();
  if (!storage) return null;
  const name = state.roots.find(r => r.filename === filename)?.name;
  if (name) {
    const referrers = await findReferrers(name, filename);
    if (referrers.length > 0) {
      const names = referrers.map(r => r.label);
      set({ error: `Can't delete ${name} — used by ${names.join(', ')}` });
      return names;
    }
  }
  await storage.delete(filename).catch(() => undefined);
  clearHistory(filename);
  const roots = await refreshRoots();
  await regenerateAggregator(roots);
  if (state.filename === filename) {
    if (roots.length > 0) await selectRootFile(roots[0].filename);
    else
      set({
        filename: null,
        source: '',
        parsed: null,
        program: undefined,
        error: null,
        emptyRoot: false,
        bindingSurface: { variables: [], actions: [] },
        componentTrees: {},
      });
  }
  return null;
}

export async function renameRootUnlocked(filename: string, desiredName: string): Promise<void> {
  const root = state.roots.find(r => r.filename === filename);
  if (!root) return;
  const newName = uniqueFileName(toComponentName(desiredName), await takenUiNames(filename));
  if (newName === root.name) return;

  const source = filename === state.filename ? state.source : await readFromDisk(filename);
  if (!source) return;
  const parser = getCodeParser();
  if (!parser) return;
  const { program } = await parser.parse(filename, source);
  const idSpan = findComponentIdSpan(
    program as Parameters<typeof findComponentIdSpan>[0],
    root.name,
  );
  if (!idSpan) return;

  const referrers = await findReferrers(root.name, filename);

  const renamed = source.slice(0, idSpan.start) + newName + source.slice(idSpan.end);
  const newFilename = `${UI_DIR}/${newName}${TSX}`;
  const storage = getStorage();
  // `Hud` -> `HUD` is one file on a case-insensitive disk: deleting the old name after the write would delete the new file.
  if (newName.toLowerCase() === root.name.toLowerCase()) {
    if (storage) await storage.delete(filename).catch(() => undefined);
    await writeToDisk(newFilename, renamed);
  } else {
    await writeToDisk(newFilename, renamed);
    if (storage) await storage.delete(filename).catch(() => undefined);
  }
  clearHistory(filename);

  for (const ref of referrers) {
    const edits = renameComponentRefEdits(ref.program as any, root.name, newName);
    if (!edits.length) continue;
    const next = applyEdits(ref.source, edits);
    await writeToDisk(ref.filename, next);
  }

  const roots = await refreshRoots();
  await regenerateAggregator(roots);
  await ensureMainWired();
  await selectRootFile(newFilename);
}

export async function duplicateRootUnlocked(filename: string): Promise<void> {
  const root = state.roots.find(r => r.filename === filename);
  if (!root) return;
  const source = filename === state.filename ? state.source : await readFromDisk(filename);
  if (!source) return;
  const parser = getCodeParser();
  if (!parser) return;
  const { program } = await parser.parse(filename, source);
  const idSpan = findComponentIdSpan(
    program as Parameters<typeof findComponentIdSpan>[0],
    root.name,
  );
  if (!idSpan) return;
  const newName = uniqueFileName(toComponentName(root.name), await takenUiNames());
  const copied = source.slice(0, idSpan.start) + newName + source.slice(idSpan.end);
  const newFilename = `${UI_DIR}/${newName}${TSX}`;
  await writeToDisk(newFilename, copied);
  const roots = await refreshRoots();
  await regenerateAggregator(roots);
  await loadAndParse(newFilename, copied, { persist: false });
}

export let watchTimer: ReturnType<typeof setInterval> | null = null;
// A scan reads every `.tsx` under `src/`, so it runs on every fifth poll, not each second.
export const UI_FILES_SCAN_EVERY = 5;
let pollCount = 0;
export let polling = false;
export let pendingWrites = 0;

export async function pollDisk(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const file = state.filename;
    if (file && pendingWrites === 0) {
      const disk = await readFromDisk(file);
      if (disk && disk !== state.source) {
        clearHistory(file);
        await loadAndParse(file, disk, { persist: false });
      }
    }
    const prev = rootsKey(state.roots);
    const roots = await refreshRoots();
    if (rootsKey(roots) !== prev) await regenerateAggregator(roots);
    if (++pollCount % UI_FILES_SCAN_EVERY === 0) {
      await refreshUiFiles();
      // `src/ui.tsx` appeared or went away: the aggregator and its wiring take the other form.
      if (roots.length > 0 && besideSceneUi !== (await hasSceneUiModule())) {
        await regenerateAggregator(roots);
      }
    }
    if (state.filename && pendingWrites === 0) {
      await augmentComponentRefs(state.filename, state.source);
    }
  } finally {
    polling = false;
  }
}

export function startWatching(): void {
  if (watchTimer) return;
  watchTimer = setInterval(() => void pollDisk(), 1000);
}

export let bootstrapped = false;

export function bootstrapCodeMode(): void {
  if (bootstrapped) return;
  bootstrapped = true;
  void (async () => {
    const roots = await refreshRoots();
    if (roots.length > 0) {
      await regenerateAggregator(roots);
      await ensureMainWired();
      await selectRootFile(roots[0].filename);
    } else {
      await restoreOrphanedUiImport();
    }
    const uiFiles = await refreshUiFiles();
    const first = uiFiles.find(f => f.editable);
    // The scan takes a while: a GUI made or picked meanwhile keeps the canvas.
    if (first && state.roots.length === 0 && !state.filename) await selectRootFile(first.filename);
    startWatching();
  })();
}
