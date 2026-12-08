/**
 * Regenerates, or checks, the optimizer toolchain lockfile. Edit the versions in
 * `optimizer-tools.package.json`; the generated `optimizer-tools.package-lock.json` is committed.
 *
 * The app installs that lock with `npm ci`, which never compares `resolved` with the entry's name.
 * So this check binds each entry to the registry tarball of its own name and version, and refuses npm
 * aliases, which the lock cannot show are intended.
 *
 * `pnpm run lock:optimizer-tools` writes the lock only when it passes these checks and every release is
 * older than `minimumReleaseAge` (pnpm-workspace.yaml). `pnpm run check:optimizer-tools` (`--check`)
 * reads the committed files only, with no network.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org/';
const NAME = '(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*';
const PACKAGE_NAME = new RegExp(`^${NAME}$`);
const ENTRY_KEY = new RegExp(`^(?:node_modules/${NAME}/)*node_modules/(${NAME})$`);
// No `/` in a version: `resolved` is compared as text, and a path segment could reach another file.
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
// Exactly one hash: with several, npm accepts a tarball that matches any of them.
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const toolsDir = path.join(scriptsDir, '../main/src/modules/optimizer/tools');
const WORKSPACE_FILE = path.join(scriptsDir, '../../../pnpm-workspace.yaml');

export const MANIFEST_FILE = path.join(toolsDir, 'optimizer-tools.package.json');
export const LOCK_FILE = path.join(toolsDir, 'optimizer-tools.package-lock.json');

// The app installs with --ignore-scripts, so a package that needs its install script arrives
// broken. Add a name here only once that package is known to work without the script.
const EXPECTED_INSTALL_SCRIPTS = [];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function lockEntries(lock) {
  return Object.entries(lock.packages ?? {})
    .filter(([key]) => key !== '')
    .map(([key, entry]) => {
      const keyName = ENTRY_KEY.exec(key)?.[1];
      return { ...entry, key, keyName, name: entry.name ?? keyName };
    });
}

export function registryTarball(name, version) {
  if (typeof name !== 'string' || typeof version !== 'string') return undefined;
  if (!PACKAGE_NAME.test(name) || !VERSION.test(version)) return undefined;
  return `${REGISTRY}${name}/-/${name.slice(name.indexOf('/') + 1)}-${version}.tgz`;
}

export function checkLock(manifest, lock, expectedInstallScripts = EXPECTED_INSTALL_SCRIPTS) {
  const problems = [];
  const pins = manifest.dependencies ?? {};
  const declared = lock.packages?.['']?.dependencies ?? {};
  for (const name of new Set([...Object.keys(pins), ...Object.keys(declared)])) {
    const version = lock.packages?.[`node_modules/${name}`]?.version;
    if (declared[name] !== pins[name] || version !== pins[name]) {
      problems.push(
        `${name}: pinned ${pins[name]}, the lock declares ${declared[name]} and has ${version}`,
      );
    }
  }
  for (const entry of lockEntries(lock)) {
    const tarball = registryTarball(entry.name, entry.version);
    if (entry.keyName === undefined) {
      problems.push(`${entry.key}: the key is not a node_modules path of package names`);
    } else if (entry.name !== entry.keyName) {
      problems.push(`${entry.key}: is named ${entry.name}, not ${entry.keyName}`);
    }
    if (tarball === undefined) {
      problems.push(`${entry.key}: ${entry.name}@${entry.version} is not a name and a version`);
    } else if (entry.resolved !== tarball) {
      problems.push(`${entry.key}: resolves to ${entry.resolved}, not to ${tarball}`);
    }
    if (!entry.integrity) problems.push(`${entry.key}: no integrity`);
    else if (!SHA512.test(entry.integrity)) {
      problems.push(`${entry.key}: the integrity is not one sha512 hash (${entry.integrity})`);
    }
    if (entry.hasInstallScript && !expectedInstallScripts.includes(entry.name)) {
      problems.push(`${entry.key}: has an install script, which is not expected`);
    }
  }
  return problems;
}

export function readMinimumReleaseAge(workspaceYaml) {
  const match = /^minimumReleaseAge:[ \t]*(\d+)[ \t]*(?:#.*)?$/m.exec(workspaceYaml);
  return match ? Number(match[1]) : undefined;
}

/**
 * The registry's `time` and `versions` maps of each package. A request carries the package name
 * and no more.
 */
export async function fetchRegistryPackages(names, fetchImpl = fetch) {
  const packages = new Map();
  await Promise.all(
    [...new Set(names)].map(async name => {
      const response = await fetchImpl(REGISTRY + name.replace('/', '%2F'));
      if (!response.ok) throw new Error(`${name}: the registry answered ${response.status}`);
      const { time = {}, versions = {} } = await response.json();
      packages.set(name, { time, versions });
    }),
  );
  return packages;
}

export function registryIntegrityProblems(lock, packages) {
  const problems = [];
  for (const { name, version, integrity } of lockEntries(lock)) {
    const published = packages.get(name)?.versions[version]?.dist?.integrity;
    if (integrity !== published) {
      problems.push(
        `${name}@${version}: the lock has integrity ${integrity}, the registry has ${published}`,
      );
    }
  }
  return problems;
}

export function releaseAgeProblems(lock, packages, minimumReleaseAge, now = Date.now()) {
  const problems = [];
  for (const { name, version } of lockEntries(lock)) {
    const published = Date.parse(packages.get(name)?.time[version]);
    if (Number.isNaN(published)) {
      problems.push(`${name}@${version}: the registry gives no publish time`);
    } else if (now - published < minimumReleaseAge * 60_000) {
      problems.push(
        `${name}@${version}: published ${new Date(published).toISOString()}, ` +
          `less than ${minimumReleaseAge} minutes ago`,
      );
    }
  }
  return problems;
}

const SHELL_SPECIAL = /[\s"^&|<>()%!]/;

function quoteForShell(arg) {
  return SHELL_SPECIAL.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

export function npmRun(args) {
  if (process.platform !== 'win32') return { command: 'npm', args, options: {} };
  return { command: 'npm.cmd', args: args.map(quoteForShell), options: { shell: true } };
}

export async function writeCheckedLock(
  lockText,
  {
    manifest,
    manifestFile = MANIFEST_FILE,
    lockFile = LOCK_FILE,
    expectedInstallScripts = EXPECTED_INSTALL_SCRIPTS,
    minimumReleaseAge,
    fetchImpl = fetch,
    now = Date.now(),
  },
) {
  const lock = JSON.parse(lockText);
  const problems = checkLock(manifest ?? readJson(manifestFile), lock, expectedInstallScripts);
  if (problems.length === 0) {
    const names = lockEntries(lock).map(entry => entry.name);
    const packages = await fetchRegistryPackages(names, fetchImpl);
    problems.push(...registryIntegrityProblems(lock, packages));
    problems.push(...releaseAgeProblems(lock, packages, minimumReleaseAge, now));
  }
  if (problems.length > 0) {
    throw new Error(`The new lock was not written:\n${problems.join('\n')}`);
  }
  fs.writeFileSync(lockFile, lockText);
}

function workspaceMinimumReleaseAge() {
  const minimumReleaseAge = readMinimumReleaseAge(fs.readFileSync(WORKSPACE_FILE, 'utf8'));
  if (minimumReleaseAge === undefined) {
    throw new Error(
      `${path.relative(process.cwd(), WORKSPACE_FILE)} sets no minimumReleaseAge. ` +
        'The release-age check of the lock reads it, so set it there first.',
    );
  }
  return minimumReleaseAge;
}

function makeLock() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'optimizer-tools-'));
  try {
    fs.copyFileSync(MANIFEST_FILE, path.join(tmp, 'package.json'));
    const npm = npmRun([
      'install',
      '--package-lock-only',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ]);
    execFileSync(npm.command, npm.args, { cwd: tmp, stdio: 'inherit', ...npm.options });
    return fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--check')) {
    const problems = checkLock(readJson(MANIFEST_FILE), readJson(LOCK_FILE));
    if (problems.length > 0) throw new Error(problems.join('\n'));
    console.log('optimizer-tools.package-lock.json agrees with the pins');
    return;
  }
  const minimumReleaseAge = workspaceMinimumReleaseAge();
  await writeCheckedLock(makeLock(), { minimumReleaseAge });
  console.log('updated optimizer-tools.package-lock.json');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
