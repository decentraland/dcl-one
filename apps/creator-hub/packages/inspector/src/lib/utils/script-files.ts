import { EXTENSIONS, getParentPath } from '../data-layer/host/fs-utils';
import { joinPath, normalizePath } from './path-utils';

/** The file a Script's string param names, relative to the script's folder; undefined for empty, url-like or unclean values. */
export function resolveScriptFile(scriptPath: string, value: string): string | undefined {
  if (!value || value.includes(':') || normalizePath(value) !== value) return undefined;
  return normalizePath(joinPath(getParentPath(scriptPath), value));
}

/** Whether a file param names a file missing from the scene. Picker paths are scene-root relative, not script-relative. */
export function isMissingSceneFile(value: string, files: ReadonlySet<string>): boolean {
  if (!value || value.includes(':') || normalizePath(value) !== value) return false;
  return !files.has(value.toLowerCase());
}

export function isMissingScriptFile(
  scriptPath: string,
  value: string,
  files: ReadonlySet<string>,
): boolean {
  const file = resolveScriptFile(scriptPath, value);
  if (!file) return false;
  const lower = file.toLowerCase();
  return EXTENSIONS.some(extension => lower.endsWith(extension)) && !files.has(lower);
}
