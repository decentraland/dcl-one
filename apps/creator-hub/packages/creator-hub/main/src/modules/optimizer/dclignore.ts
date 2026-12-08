// Enough of `.dclignore` to tell whether an optimizer output is left out of the deploy. sdk-commands feeds the lines
// (plus defaults) to the `ignore` package: gitignore semantics. A slash-less pattern matches at any depth, a slashed one
// anchors at the root, a trailing slash means directories, `!` un-ignores, and the last match wins. A matched directory
// takes everything under it.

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

type Rule = { regex: RegExp; negated: boolean; anchored: boolean; directoryOnly: boolean };

function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

export function parseDclignore(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
}

function compile(pattern: string): Rule | null {
  let body = pattern;
  const negated = body.startsWith('!');
  if (negated) body = body.slice(1);
  const directoryOnly = body.endsWith('/');
  if (directoryOnly) body = body.slice(0, -1);
  if (body.startsWith('/')) body = body.slice(1);
  if (body.length === 0) return null;
  // A slash anywhere anchors the pattern at the root; `**/x` is the explicit "any depth" form.
  const anchored = body.includes('/') && !body.startsWith('**/');
  return { regex: globToRegExp(body), negated, anchored, directoryOnly };
}

function matches(rule: Rule, relPath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  const subject = rule.anchored ? relPath : relPath.slice(relPath.lastIndexOf('/') + 1);
  return rule.regex.test(subject);
}

export function createIgnoreMatcher(patterns: string[]): (relPath: string) => boolean {
  const rules = patterns.map(compile).filter((rule): rule is Rule => rule !== null);
  return relPath => {
    const segments = relPath.split('/').filter(Boolean);
    for (let depth = 1; depth <= segments.length; depth++) {
      const candidate = segments.slice(0, depth).join('/');
      const isDirectory = depth < segments.length;
      let ignored = false;
      for (const rule of rules) {
        if (matches(rule, candidate, isDirectory)) ignored = !rule.negated;
      }
      if (ignored) return true;
    }
    return false;
  };
}
