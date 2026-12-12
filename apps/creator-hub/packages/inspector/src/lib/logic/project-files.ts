import ignore from 'ignore';

/**
 * What the Local Assets panel leaves out of the scene folder: dependencies, the build output in
 * `bin/`, the SDK's context for AI assistants and their instruction files, the engine's saved
 * state (`*.crdt`), and dot files and folders other than the two ignore files creators edit.
 */
export const HIDDEN_PROJECT_PATTERNS = [
  'node_modules',
  '.*',
  '!.dclignore',
  '!.gitignore',
  '/bin',
  '/agent',
  '/dclcontext',
  '*.crdt',
  'AGENT.md',
  'AGENTS.md',
  'AGENTS.override.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'CRUSH.md',
  'GEMINI.md',
  'QWEN.md',
  'WARP.md',
  'cursor.config',
  'cursorignore',
  'skills-lock.json',
];

/** The `.dclignore` that `sdk-commands` uses when a scene has none. */
const DEFAULT_DCL_IGNORE = [
  '.*',
  'package.json',
  'package-lock.json',
  'yarn-lock.json',
  'build.json',
  'export',
  'tsconfig.json',
  'tslint.json',
  'node_modules',
  'dclcontext',
  '**/*.ts',
  '**/*.tsx',
  'Dockerfile',
  'thumbnails',
  'dist',
  'README.md',
  '*.blend',
  '*.fbx',
  '*.zip',
  '*.rar',
  '*.map',
  'cursor.config',
  'cursorignore',
];

/** Patterns `sdk-commands` adds to every scene's list. */
const ALWAYS_IGNORED = ['.*', 'node_modules', '**/*.ts', '**/*.tsx', 'node_modules/**', '*.md'];

/**
 * The patterns `sdk-commands` leaves out of a published scene, given the scene's `.dclignore`
 * (null when it has none). Mirrors `getDCLIgnorePatterns` in
 * `library/js-sdk-toolchain/packages/@dcl/sdk-commands/src/logic/dcl-ignore.ts`.
 */
export function getPublishIgnorePatterns(dclIgnore: string | null): string[] {
  const own = (dclIgnore?.split('\n') ?? DEFAULT_DCL_IGNORE)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  return Array.from(new Set([...own, ...DEFAULT_DCL_IGNORE, ...ALWAYS_IGNORED]));
}

// Scene code is never uploaded as it is: `sdk-commands` builds it into `bin/index.js`.
const SCRIPT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;

/**
 * Whether a publish leaves `path` (relative to the scene folder) out. A folder is named with a
 * trailing `/`. Script sources count as published, since the build carries them.
 */
export function createUnpublishedTest(patterns: string[]): (path: string) => boolean {
  const matcher = ignore().add(patterns);
  return path => {
    if (!path || path.startsWith('../') || path.startsWith('/')) return false;
    if (!path.endsWith('/') && SCRIPT_FILE.test(path)) return false;
    try {
      return matcher.ignores(path);
    } catch {
      return false;
    }
  };
}

// Wildcards and a trailing space are literal in a path, so they are escaped in its rule.
const escapeRule = (path: string) => path.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ ');

/**
 * The `.dclignore` that leaves `path` (a folder named with a trailing `/`) out of the published
 * scene, or brings it back (`published`), changing as little as it can: it drops the scene's own
 * rule for that path first, and only adds one (`/path`, or `!/path` to bring it back) when that is
 * not enough. A scene with no `.dclignore` starts from the default list, which `sdk-commands`
 * uses then, so a rule that brings back one of its entries lands after it.
 *
 * Returns null when no rule can do it: a file is always left out by `sdk-commands` (`*.md`, dot
 * files), a folder above it is left out (a rule cannot bring back a file inside it), or it is
 * already in that state.
 */
export function getPublishRulesWith(
  dclIgnore: string | null,
  path: string,
  published: boolean,
): string | null {
  const isUnpublished = (content: string | null) =>
    createUnpublishedTest(getPublishIgnorePatterns(content))(path);
  if (isUnpublished(dclIgnore) !== published) return null;

  const folder = path.endsWith('/');
  const name = escapeRule(folder ? path.slice(0, -1) : path);
  const ownRules = new Set([name, `/${name}`, `${name}/`, `/${name}/`]);
  const rule = `/${name}${folder ? '/' : ''}`;
  const lines = dclIgnore === null ? [...DEFAULT_DCL_IGNORE] : dclIgnore.split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();

  const kept = lines.filter(line => {
    const trimmed = line.trim();
    return published
      ? !ownRules.has(trimmed)
      : !(trimmed.startsWith('!') && ownRules.has(trimmed.slice(1)));
  });
  // A rule that brings a path back follows the original lines: dropping a line that is also a
  // default would let `sdk-commands` add that default again after the rule.
  const added = published ? [...lines, `!${rule}`] : [...kept, rule];
  for (const candidate of [kept, added]) {
    const content = candidate.join('\n') + '\n';
    if (isUnpublished(content) !== published) return content;
  }
  return null;
}

/** Where a path relative to the scene folder sits relative to `assets/`, the folder thumbnails are named after. */
export function getAssetsRelativePath(path: string): string {
  return path.startsWith('assets/') ? path.slice('assets/'.length) : `../${path}`;
}
