/**
 * What an editor tool declares about itself. Built-in tools declare it too, and the
 * context they get refuses anything outside it, so the same tool can later run as a
 * sandboxed third-party plugin without a rewrite (`docs/adr/2026-12-07-creator-hub-editor-tools.md`).
 */

/** Bumped on a breaking change to `ToolContext` or the manifest. */
export const EDITOR_TOOL_API_VERSION = 1;

export type ToolPermissions = {
  /** Scene-relative path patterns the tool may read and write; `*` stays in one folder, `**` spans folders. */
  files: string[];
  /** Further patterns the tool may only read and list, e.g. a scene's images to copy from. */
  readFiles?: string[];
  /** Component names the tool may read and write, e.g. `core::GltfContainer`. */
  components: string[];
  /** May list the asset packs' models and copy one into the scene (under `assets/asset-packs`). */
  catalog?: boolean;
  /** May ask where the scene's ground is: the surface of a terrain, say. */
  ground?: boolean;
  /** May read and change which entities the editor has selected. */
  selection?: boolean;
};

export type ToolManifest = {
  /** Stable unique id, e.g. `dcl.terrain` or `my-org.my-tool`. */
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  permissions: ToolPermissions;
};

export class ToolPermissionError extends Error {
  constructor(toolId: string, what: string) {
    // untranslated: an error for developers
    super(`Editor tool "${toolId}" may not access ${what}`);
    this.name = 'ToolPermissionError';
  }
}

function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*';
        i++;
      } else {
        source += '[^/]*';
      }
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

/** Normalised scene-relative path, or null for one that escapes the scene (`..`, absolute). */
export function normalizeScenePath(path: string): string | null {
  const parts: string[] = [];
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) return null;
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.join('/');
}

export function isFileAllowed(manifest: ToolManifest, path: string): boolean {
  const normalized = normalizeScenePath(path);
  if (normalized === null) return false;
  return manifest.permissions.files.some(pattern => globToRegExp(pattern).test(normalized));
}

/** Whether the tool may read a path: one it may write, or one only granted for reading. */
export function isFileReadable(manifest: ToolManifest, path: string): boolean {
  const normalized = normalizeScenePath(path);
  if (normalized === null) return false;
  if (isFileAllowed(manifest, normalized)) return true;
  return (manifest.permissions.readFiles ?? []).some(pattern =>
    globToRegExp(pattern).test(normalized),
  );
}

export function assertFileReadable(manifest: ToolManifest, path: string): string {
  const normalized = normalizeScenePath(path);
  if (normalized === null || !isFileReadable(manifest, normalized)) {
    throw new ToolPermissionError(manifest.id, `the file "${path}"`);
  }
  return normalized;
}

export function isComponentAllowed(manifest: ToolManifest, component: string): boolean {
  return manifest.permissions.components.includes(component);
}

export function assertFileAllowed(manifest: ToolManifest, path: string): string {
  const normalized = normalizeScenePath(path);
  if (normalized === null || !isFileAllowed(manifest, normalized)) {
    throw new ToolPermissionError(manifest.id, `the file "${path}"`);
  }
  return normalized;
}

export function assertComponentAllowed(manifest: ToolManifest, component: string): void {
  if (!isComponentAllowed(manifest, component)) {
    throw new ToolPermissionError(manifest.id, `the component "${component}"`);
  }
}

/** Problems that make a manifest unusable, empty when it is fine. */
export function validateManifest(manifest: ToolManifest): string[] {
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(manifest.id)) {
    problems.push(`id "${manifest.id}" must be dotted lowercase, e.g. "my-org.my-tool"`);
  }
  if (manifest.apiVersion !== EDITOR_TOOL_API_VERSION) {
    problems.push(
      `apiVersion ${manifest.apiVersion} is not supported (this editor has ${EDITOR_TOOL_API_VERSION})`,
    );
  }
  for (const pattern of [
    ...manifest.permissions.files,
    ...(manifest.permissions.readFiles ?? []),
  ]) {
    if (normalizeScenePath(pattern.replace(/\*/g, 'x')) === null) {
      problems.push(`file pattern "${pattern}" leaves the scene folder`);
    }
    if (pattern === '**' || pattern.startsWith('**')) {
      problems.push(`file pattern "${pattern}" would grant the whole scene folder`);
    }
  }
  return problems;
}
