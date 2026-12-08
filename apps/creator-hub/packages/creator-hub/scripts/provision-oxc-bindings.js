/**
 * Ensures the packaged app ships a loadable oxc-parser native binding for the arch being built.
 *
 * The binding is an optional per-platform dependency, so one install brings only the host's binding.
 * electron-builder packs every arch's dmg from that single node_modules, and the Intel dmg shipped
 * without one and crashed on launch ("Failed to load native binding").
 *
 * beforePack runs once per arch, so the matching darwin binding is fetched from its npm tarball into
 * node_modules. `npm pack` touches only its own temp cwd; an install would reconcile the whole tree.
 * Only macOS needs it: the other runners install their own binding.
 */
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';

function archName(context) {
  const raw = context.arch;
  if (typeof raw === 'string') return raw;
  const names = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
  return names[raw] ?? os.arch();
}

/**
 * Downloads a single npm package tarball and extracts it into destDir. `npm pack` writes only to
 * its own temp cwd, so this never reconciles or prunes the workspace's node_modules tree. No-op
 * when the sentinel file (proof the package is already present) already exists.
 */
function ensurePackage(spec, destDir, sentinel) {
  if (fs.existsSync(path.join(destDir, sentinel))) return false;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-oxc-'));
  try {
    execFileSync('npm', ['pack', spec], { cwd: tmp, stdio: ['ignore', 'ignore', 'inherit'] });
    const tgz = fs.readdirSync(tmp).find(f => f.endsWith('.tgz'));
    if (!tgz) throw new Error(`provision-oxc-bindings: npm pack produced no tarball for ${spec}`);
    fs.mkdirSync(destDir, { recursive: true });
    execFileSync('tar', ['-xzf', path.join(tmp, tgz), '-C', destDir, '--strip-components=1']);
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export default async function provisionOxcBindings(context) {
  const electronPlatform = context.electronPlatformName ?? process.platform;
  if (electronPlatform !== 'darwin' && electronPlatform !== 'mas') return;

  const arch = archName(context);
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`provision-oxc-bindings: unexpected macOS arch ${arch}`);
  }

  const appDir = context.appDir ?? context.packager?.info?.appDir;
  if (!appDir) {
    console.warn('provision-oxc-bindings: no appDir in context');
    return;
  }
  const rootDir = path.resolve(appDir, '../..');
  const oxcDir = path.join(rootDir, 'node_modules/@oxc-parser');

  const version = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'node_modules/oxc-parser/package.json'), 'utf8'),
  ).version;

  const nativePkg = `binding-darwin-${arch}`;
  const nativeFile = `parser.darwin-${arch}.node`;
  if (
    ensurePackage(`@oxc-parser/${nativePkg}@${version}`, path.join(oxcDir, nativePkg), nativeFile)
  ) {
    console.log(`provision-oxc-bindings: added @oxc-parser/${nativePkg}@${version}`);
  }

  // The native binding for this arch MUST be present or the packaged app crashes on launch.
  const nativePath = path.join(oxcDir, nativePkg, nativeFile);
  if (!fs.existsSync(nativePath)) {
    throw new Error(`provision-oxc-bindings: missing ${nativePath} for darwin-${arch}`);
  }
}
