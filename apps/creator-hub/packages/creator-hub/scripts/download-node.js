/**
 * Downloads a real Node.js binary into `node-bin/`, so scene tooling (`sdk-commands`, npm, the scene
 * optimizer) runs on Node rather than on Electron. Node's ABI is what `sharp` and `isolated-vm` ship
 * builds for. Runs in the electron-builder `beforePack` hook, once per target arch.
 */
import path from 'path';
import fs from 'fs';
import os from 'os';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';

const NODE_VERSION = 'v22.23.2';
const DIST_BASE = `https://nodejs.org/dist/${NODE_VERSION}`;

const PLATFORMS = { darwin: 'darwin', mas: 'darwin', win32: 'win', linux: 'linux' };

function archName(context) {
  const raw = context.arch;
  if (typeof raw === 'string') return raw;
  const names = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
  return names[raw] ?? os.arch();
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function expectedHash(shasums, archiveName) {
  const line = shasums.split('\n').find(l => l.trim().endsWith(` ${archiveName}`));
  if (!line) throw new Error(`no SHASUMS256 entry for ${archiveName}`);
  return line.trim().split(/\s+/)[0];
}

/**
 * Unpacks the archive whole, keeping Node's own layout. npm derives its global prefix from
 * `process.execPath` and expects `<prefix>/lib/node_modules` beside it; a flat binary gives it a prefix
 * with nothing under it, and `npm exec` fails with ENOENT.
 */
function extract(archive, archiveName, destDir, isWindows) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-node-'));
  const archivePath = path.join(tmp, archiveName);
  fs.writeFileSync(archivePath, archive);

  try {
    fs.mkdirSync(destDir, { recursive: true });

    if (isWindows) {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', tmp]);
      const stripped = path.basename(archiveName, '.zip');
      for (const entry of fs.readdirSync(path.join(tmp, stripped))) {
        fs.cpSync(path.join(tmp, stripped, entry), path.join(destDir, entry), {
          recursive: true,
        });
      }
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', destDir, '--strip-components=1']);
    }

    // Headers and docs are a third of the download and are never read at runtime; node-gyp
    // fetches its own headers when something has to be compiled. Nothing the Hub spawns uses
    // corepack. `lib` / `node_modules` stay — that is where npm lives, and npm's prefix
    // resolution expects to find it there. LICENSE stays with the binary.
    const corepack = isWindows
      ? ['corepack', 'corepack.cmd', path.join('node_modules', 'corepack')]
      : [path.join('bin', 'corepack'), path.join('lib', 'node_modules', 'corepack')];
    for (const junk of ['include', 'share', 'CHANGELOG.md', 'README.md', ...corepack]) {
      fs.rmSync(path.join(destDir, junk), { recursive: true, force: true });
    }

    const dest = path.join(destDir, ...(isWindows ? ['node.exe'] : ['bin', 'node']));
    if (!fs.existsSync(dest)) throw new Error(`download-node: no binary at ${dest}`);
    if (!isWindows) fs.chmodSync(dest, 0o755);
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Strips the Linux binary's debug info, keeping the dynamic symbol table that native addons bind
 * through. Only after the archive's checksum passes. macOS and Windows binaries are signed, so they
 * are left alone; a failed strip ships the binary as downloaded.
 */
function stripLinuxBinary(binary, platform) {
  if (platform !== 'linux' || process.platform !== 'linux') return;
  const before = fs.statSync(binary).size;
  try {
    execFileSync('strip', [binary], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    console.warn(
      `download-node: strip failed, shipping the binary as downloaded: ${error.message}`,
    );
    return;
  }
  console.log(`download-node: stripped ${binary} (${before} -> ${fs.statSync(binary).size} bytes)`);
}

/**
 * `isolated-vm` has no prebuild for Intel Mac and would otherwise compile from source, which needs
 * Xcode and creators do not have. A cross-compiled build is vendored and dropped beside the binary,
 * where node-gyp-build looks for `prebuilds/`.
 *
 * Built with: npx node-gyp rebuild --release --arch=x64 --target=<NODE_VERSION minus the v> from
 * node_modules/isolated-vm, on any Mac. Rebuild when NODE_VERSION crosses a major.
 */
function copyVendoredPrebuilds(binaryDir, platform, arch) {
  if (platform !== 'darwin' || arch !== 'x64') return;
  // The vendored build is for the ABI of Node 22 (127). With another major it would never load,
  // and Intel Macs would try to compile isolated-vm, so the build stops here.
  if (!NODE_VERSION.startsWith('v22.')) {
    throw new Error(
      `download-node: the vendored isolated-vm build is for Node 22 (ABI 127), not ${NODE_VERSION}; rebuild it`,
    );
  }

  const src = path.join(
    import.meta.dirname,
    'vendor',
    'isolated-vm',
    'darwin-x64',
    'isolated-vm.abi127.node',
  );
  if (!fs.existsSync(src)) {
    console.warn('download-node: vendored Intel Mac isolated-vm build missing, skipping:', src);
    return;
  }

  const prebuildDir = path.join(binaryDir, 'prebuilds', 'darwin-x64');
  fs.mkdirSync(prebuildDir, { recursive: true });
  fs.copyFileSync(src, path.join(prebuildDir, 'isolated-vm.abi127.node'));
  console.log('download-node: added vendored isolated-vm build for darwin-x64');
}

export default async function downloadNode(context) {
  const appDir = context.appDir ?? context.packager?.info?.appDir;
  if (!appDir) {
    console.warn('download-node: no appDir in context');
    return;
  }

  const electronPlatform = context.electronPlatformName ?? process.platform;
  const platform = PLATFORMS[electronPlatform];
  if (!platform) throw new Error(`download-node: unsupported platform ${electronPlatform}`);

  const arch = archName(context);
  const isWindows = platform === 'win';
  const archiveName = `node-${NODE_VERSION}-${platform}-${arch}.${isWindows ? 'zip' : 'tar.gz'}`;
  const destDir = path.join(appDir, 'node-bin');

  // beforePack runs once per arch and each run overwrites node-bin, so a stale binary from
  // the previous arch of a multi-arch build never survives into the wrong package.
  fs.rmSync(destDir, { recursive: true, force: true });

  console.log(`download-node: fetching ${archiveName}`);
  const [archive, shasums] = await Promise.all([
    fetchBuffer(`${DIST_BASE}/${archiveName}`),
    fetchBuffer(`${DIST_BASE}/SHASUMS256.txt`).then(b => b.toString('utf8')),
  ]);

  const expected = expectedHash(shasums, archiveName);
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) {
    throw new Error(`download-node: checksum mismatch for ${archiveName}`);
  }

  const dest = extract(archive, archiveName, destDir, isWindows);
  stripLinuxBinary(dest, platform);
  copyVendoredPrebuilds(path.dirname(dest), electronPlatform, arch);
  console.log(`download-node: installed ${NODE_VERSION} ${platform}-${arch} at ${dest}`);
}
