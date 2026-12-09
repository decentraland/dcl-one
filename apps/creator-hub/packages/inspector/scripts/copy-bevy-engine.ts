import fs from 'fs';
import { resolve } from 'path';

// Copy the prebuilt bevy-explorer web bundle (engine wasm + JS glue) into the
// inspector's served `public/bevy-engine/` dir, then add our own `engine.html`
// host page. The Bevy renderer mounts that host page in a same-origin iframe; the
// browser only enables the wasm's SharedArrayBuffer threads when the document is
// served with COOP/COEP, which the dev server (build.js) + Electron stamp on. The
// copied bundle is kept out of git (see .gitignore) — a large (~100MB) build
// artifact from the installed npm package, exactly like `public/bin` from
// @dcl/asset-packs.
//
// The engine package ships the "react-web" layout (since ~commit-4472a75): the
// engine proper lives under `engine/` (engine.js + boot.js + pkg/ wasm), and the
// package's ROOT index.html is the full Decentraland React HUD served from a CDN —
// NOT a bare, embeddable engine. So we DON'T use that index.html; we ship our own
// `engine.html` (copied from `scripts/bevy-engine-host/`) that boots the engine
// same-origin via its boot contract (`engine/boot.js` + `__bevyLaunch`). See
// engine-iframe.ts.

const PACKAGE = '@dcl-regenesislabs/bevy-explorer-web';

console.log(`Copying "${PACKAGE}" into "public/bevy-engine"...`);

// Try to find the engine package at different levels.
// `engine/boot.js` marks the react-web layout our host page boots against.
const possiblePaths = [
  resolve(import.meta.dirname, `../node_modules/${PACKAGE}`), // packages/inspector level
  resolve(import.meta.dirname, `../../../node_modules/${PACKAGE}`), // root level
];

let sourceDir: string | null = null;
for (const path of possiblePaths) {
  if (fs.existsSync(resolve(path, 'engine', 'boot.js'))) {
    // The real folder: copying a linked package folder would copy the link, not the files.
    sourceDir = fs.realpathSync(path);
    console.log(`Found ${PACKAGE} at: ${path}`);
    break;
  }
}

if (!sourceDir) {
  throw new Error(
    `Could not find ${PACKAGE} (with engine/boot.js) at packages/inspector or root ` +
      'level. Run `pnpm install`.',
  );
}

const destDir = resolve(import.meta.dirname, '../public/bevy-engine');

// Fresh copy each build so a bumped engine version can't leave stale files behind.
fs.rmSync(destDir, { recursive: true, force: true });
fs.cpSync(sourceDir, destDir, {
  recursive: true,
  // Skip the package's own node_modules and package.json — we serve engine
  // assets, not a package.
  filter: src => !src.includes(`${PACKAGE}/node_modules`),
});

// A local engine build replaces the package's `engine/` files, for trying engine changes that
// no published package has yet. Set BEVY_ENGINE_DIR, or write the path into the gitignored
// `bevy-engine.local` beside package.json, to a built web engine folder holding `engine/boot.js`
// (for this repo, `rendering/bevy-explorer/source/deploy/web` after `just wasm`). The package is
// still copied first, for the files a local build does not make (the package root).
const localFile = resolve(import.meta.dirname, '../bevy-engine.local');
const localSetting =
  process.env.BEVY_ENGINE_DIR?.trim() ||
  (fs.existsSync(localFile) ? fs.readFileSync(localFile, 'utf8').trim() : '');
if (localSetting) {
  const localDir = resolve(import.meta.dirname, '..', localSetting);
  if (!fs.existsSync(resolve(localDir, 'engine', 'boot.js'))) {
    throw new Error(
      `Local Bevy engine "${localDir}" has no engine/boot.js. Build it, or unset it.`,
    );
  }
  fs.cpSync(resolve(localDir, 'engine'), resolve(destDir, 'engine'), {
    recursive: true,
    filter: src => !src.endsWith('.gitignore'),
  });
  // A local `wasm-pack` build alone leaves out the scene runtime's pkg-guest and pkg-rewrite,
  // which only `just wasm` makes; the engine then retries a 404 forever at runtime.
  const engineDir = resolve(destDir, 'engine');
  const missing = new Set<string>();
  for (const file of fs.readdirSync(engineDir).filter(name => name.endsWith('.js'))) {
    const source = fs.readFileSync(resolve(engineDir, file), 'utf8');
    for (const [, target] of source.matchAll(/new URL\(["'`]\.\/([^"'`$?]+)/g)) {
      if (!fs.existsSync(resolve(engineDir, target))) missing.add(target);
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `Local Bevy engine "${localDir}" lacks files its engine loads: ${[...missing].join(', ')}. ` +
        'Build them (`just wasm` in rendering/bevy-explorer/source), or unset it.',
    );
  }
  console.warn(`Using the LOCAL Bevy engine from ${localDir}, not ${PACKAGE}.`);
}

// Add our host page. The engine boots into THIS document (same-origin) rather
// than the package's CDN React HUD.
const hostSrc = resolve(import.meta.dirname, 'bevy-engine-host');
fs.cpSync(hostSrc, destDir, { recursive: true });

console.log(`Copied bevy engine bundle + host page → ${destDir}`);
