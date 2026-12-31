// The parts of contract-check.mjs that need no browser: which one to open, where requests go, and
// whether two pictures are the same.
import { existsSync } from 'node:fs';
import { findChrome } from '../../bevy-explorer/source/local-harness/web-driver/driver.mjs';

const WINDOWS_CHROME = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';

/** `CHROME_PATH`, else Windows Chrome where WSL shows it, else this system's own; null without one. */
export function browserPath(env = process.env, exists = existsSync, find = findChrome) {
  return !env.CHROME_PATH && exists(WINDOWS_CHROME) ? WINDOWS_CHROME : find(env);
}

/** Whether `chrome` is a Windows program started from WSL: its paths and processes are Windows'. */
export const isWindowsFromWsl = (chrome, platform = process.platform) => platform === 'linux' && chrome.startsWith('/mnt/');

// where one dcl-one node serves what these production hosts serve
const NODE_PATHS = { 'peer.decentraland.org': '', 'marketplace-api.decentraland.org': '/marketplace-api' };
export const REDIRECTED = Object.keys(NODE_PATHS).map((host) => `https://${host}/*`);

/** The address on `node` (an origin such as https://dcl.dev) that answers for a production one. */
export function onNode(url, node) {
  const { hostname, pathname, search } = new URL(url);
  return hostname in NODE_PATHS ? `${new URL(node).origin}${NODE_PATHS[hostname]}${pathname}${search}` : url;
}

/** `{ host: requests }` as one line, the busiest first. */
export const hostsLine = (hosts) => Object.entries(hosts).sort(([, a], [, b]) => b - a).map(([host, count]) => `${host} ${count}`).join(', ');

/** Compares two pictures' RGBA bytes. A pixel differs when a channel, alpha included, is more than
 *  `channel` apart. `patch` counts those whose neighbours all differ too: runs of one build differ in
 *  lines a pixel wide, where an edge falls a fraction of a pixel away, and never in patches. `drawn` is
 *  the emptier picture's share of pixels unlike its first one. It runs in the page as well, so it uses
 *  nothing from outside itself. */
export function comparePixels(a, b, width, channel) {
  const total = a.length / 4;
  const apart = (x, i, y, j) => [0, 1, 2, 3].some((c) => Math.abs(x[i + c] - y[j + c]) > channel);
  const drawnIn = (pixels) => {
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) if (apart(pixels, i, pixels, 0)) count++;
    return count / total;
  };
  const differs = Uint8Array.from({ length: total }, (_, p) => (apart(a, p * 4, b, p * 4) ? 1 : 0));
  const differing = [];
  let patch = 0;
  for (let p = 0; p < total; p++) {
    if (!differs[p]) continue;
    differing.push(p);
    const x = p % width;
    if (x === 0 || x === width - 1) continue;
    if ([-width, 0, width].every((row) => differs[p + row - 1] && differs[p + row] && differs[p + row + 1])) patch++;
  }
  return { share: differing.length / total, patch, drawn: Math.min(drawnIn(a), drawnIn(b)), differing };
}

/** One build compared with itself, on both backends, gave a patch of 1 pixel and 0.3% of the picture at
 *  most. A changed area of 6x6 pixels is a patch of 16, and a lost outline is 1.5% of an avatar's. */
export const LIMITS = { channel: 8, patch: 8, share: 0.005, drawn: 0.01 };

/** Why two compared pictures do not pass, or null. */
export function pictureProblem({ sizes: [before, now], share, patch, drawn }) {
  if (before !== now) return `it was ${before} and is ${now}`;
  // two blank pictures are the same, and show nothing
  if (drawn < LIMITS.drawn) return `a picture is blank: ${percent(drawn)} of it is drawn`;
  if (patch > LIMITS.patch) return `it changed in patches (${patch} pixels inside them)`;
  return share > LIMITS.share ? `${percent(share)} of its pixels differ, over ${percent(LIMITS.share)}` : null;
}

export const percent = (share) => `${(share * 100).toFixed(2)}%`;
