/**
 * Fetches the Chrome DevTools frontend the Hub opens against Unity's CDP server
 * (main/src/modules/devtools.ts) into `devtools-frontend/`.
 *
 * Pinned by commit in this repo rather than a git submodule: git verifies the objects against that
 * hash. Runs from `make install-creator-hub` and from the `beforePack` hook, so packaging has it even
 * when node_modules came from cache.
 *
 * Trace fixtures and the Lighthouse, legacy test-runner and TypeScript build parts are left out:
 * `devtools_app.html` never reaches them. Only `en-US` is kept, as the locale and the fallback.
 */
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const REPO = 'https://github.com/decentraland/devtools-frontend.git';
const COMMIT = '6c29ec99b4136ffc2693a6645dde48c04d5cdf96';
const EXCLUDED = [
  '.git',
  'panels/timeline/fixtures',
  'panels/lighthouse',
  'entrypoints/lighthouse_worker',
  'third_party/lighthouse',
  'legacy_test_runner',
];
const LOCALES = 'core/i18n/locales';
const KEPT_LOCALE = 'en-US.json';

function isExcluded(relativePath) {
  const posixPath = relativePath.split(path.sep).join('/');
  if (EXCLUDED.includes(posixPath) || posixPath.endsWith('tsconfig.json')) return true;
  return (
    path.posix.dirname(posixPath) === LOCALES &&
    posixPath.endsWith('.json') &&
    path.posix.basename(posixPath) !== KEPT_LOCALE
  );
}

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(packageDir, 'devtools-frontend');
const marker = path.join(target, '.pinned-commit');

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
}

function isCurrent() {
  try {
    return fs.readFileSync(marker, 'utf8').trim() === COMMIT;
  } catch {
    return false;
  }
}

function prune(dir = target) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (isExcluded(path.relative(target, full))) fs.rmSync(full, { recursive: true, force: true });
    else if (entry.isDirectory()) prune(full);
  }
}

export default function fetchDevtools() {
  if (isCurrent()) {
    prune();
    console.log(`devtools-frontend is at ${COMMIT.slice(0, 12)}`);
    return;
  }
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'devtools-frontend-'));
  try {
    git(checkout, 'init', '--quiet');
    git(checkout, 'fetch', '--quiet', '--depth', '1', REPO, COMMIT);
    git(checkout, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', COMMIT);

    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(checkout, target, {
      recursive: true,
      filter: source => !isExcluded(path.relative(checkout, source)),
    });
    fs.writeFileSync(marker, `${COMMIT}\n`);
    console.log(`devtools-frontend fetched at ${COMMIT.slice(0, 12)}`);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fetchDevtools();
}
