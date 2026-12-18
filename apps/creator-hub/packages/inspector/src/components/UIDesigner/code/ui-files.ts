/**
 * Discovery of the scene's hand-placed UI files: every `src/**\/*.tsx` that
 * imports react-ecs, wherever it lives (`src/ui.tsx`, `src/client/ui/…`).
 * The roots the editor manages under `src/ui/` are listed by `refreshRoots`;
 * this covers the rest, which the editor opens and splices in place but never
 * wires, renames or deletes.
 *
 * @module
 */
import { getCodeParser } from '../../../lib/logic/code-parser';
import type { Storage } from '../../../lib/logic/storage/types';
import { codeToUINodes } from './parse-adapter';

export interface UiFile {
  filename: string;
  /** Path below `src/`, shown in the list. */
  label: string;
  editable: boolean;
  /** Why the editor can't open it; set only when `editable` is false. */
  reason?: string;
}

export const SOURCE_DIR = 'src';
const TSX = '.tsx';
// A scan reads every file it lists, over the storage bridge: bound it.
export const MAX_DEPTH = 8;
export const MAX_FILES = 300;

export const REASON_SYNTAX = 'This file has a syntax error, so the 2D editor can’t open it.';
export const REASON_NO_COMPONENT =
  'The 2D editor can’t open this file: no component in it returns UI elements directly.';

const REACT_ECS_IMPORT = /\bfrom\s*['"]@dcl\/(?:sdk\/)?react-ecs['"]/;

export function importsReactEcs(source: string): boolean {
  return REACT_ECS_IMPORT.test(source);
}

export function uiFileLabel(filename: string): string {
  return filename.startsWith(`${SOURCE_DIR}/`) ? filename.slice(SOURCE_DIR.length + 1) : filename;
}

/** Every `.tsx` path under `src/`, sorted; a folder that can't be listed counts as empty. */
export async function listTsxFiles(storage: Storage): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: { name: string; isDirectory: boolean }[];
    try {
      entries = await storage.list(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const path = `${dir}/${e.name}`;
      if (e.isDirectory) {
        if (depth < MAX_DEPTH) await walk(path, depth + 1);
      } else if (e.name.endsWith(TSX)) {
        out.push(path);
      }
    }
  };
  await walk(SOURCE_DIR, 0);
  return out.sort((a, b) => a.localeCompare(b));
}

const classified = new Map<string, { content: string; file: UiFile }>();

async function classify(filename: string, source: string): Promise<UiFile> {
  const cached = classified.get(filename);
  if (cached && cached.content === source) return cached.file;
  const base = { filename, label: uiFileLabel(filename) };
  const parser = getCodeParser();
  // Without a parser nothing can be judged; opening the file reports that itself.
  if (!parser) return { ...base, editable: true };
  let file: UiFile;
  try {
    const result = await parser.parse(filename, source);
    if (result.errors && result.errors.length > 0) {
      file = { ...base, editable: false, reason: REASON_SYNTAX };
    } else {
      const parsed = codeToUINodes(result.program as Parameters<typeof codeToUINodes>[0], source);
      file = parsed
        ? { ...base, editable: true }
        : { ...base, editable: false, reason: REASON_NO_COMPONENT };
    }
  } catch {
    file = { ...base, editable: false, reason: REASON_SYNTAX };
  }
  classified.set(filename, { content: source, file });
  return file;
}

/** The react-ecs files under `src/`, minus `skip`; each says whether the editor can open it. */
export async function discoverUiFiles(
  storage: Storage,
  skip: (filename: string, source: string) => boolean,
): Promise<UiFile[]> {
  const files: UiFile[] = [];
  const seen = new Set<string>();
  for (const filename of await listTsxFiles(storage)) {
    let source: string;
    try {
      source = new TextDecoder().decode(
        (await storage.readFile(filename)) as unknown as Uint8Array,
      );
    } catch {
      continue;
    }
    if (!importsReactEcs(source) || skip(filename, source)) continue;
    seen.add(filename);
    files.push(await classify(filename, source));
  }
  for (const filename of classified.keys()) if (!seen.has(filename)) classified.delete(filename);
  return files;
}

export const uiFilesKey = (files: readonly UiFile[]): string =>
  files.map(f => `${f.filename}:${f.editable ? 1 : 0}:${f.reason ?? ''}`).join('|');
