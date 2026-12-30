// Tells whether a file would be left out of the deploy. `@dcl/sdk-commands` feeds the lines of
// `.dclignore` (plus the defaults below) to the `ignore` package, so this does too: gitignore
// rules, matched without case.
import ignore from 'ignore';

// Mirrors `defaultDclIgnore` in sdk-commands' dcl-ignore.ts, which the deploy always adds.
export const DEFAULT_DCLIGNORE = [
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
  'node_modules/**',
  '*.md',
  // added to the SDK's list after 7.33; Creator Hub also writes them to every scene's .dclignore
  'cursor.config',
  'cursorignore',
];

export function parseDclignore(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
}

// `relPath` is project-relative posix, the way the manifest records files. The deploy keeps only the
// first of two equal patterns, which decides what a `!` between them un-ignores.
export function createIgnoreMatcher(patterns: string[]): (relPath: string) => boolean {
  const rules = ignore({ allowRelativePaths: true }).add([...new Set(patterns)]);
  return relPath => rules.ignores(relPath);
}
