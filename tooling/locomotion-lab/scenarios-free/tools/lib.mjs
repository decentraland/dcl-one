const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Shared helpers for scenarios-free (Kata qmt7): trace loading, track zones, input world direction.
import fs from 'node:fs';

export const LOCO = LAB;
export const RUNS = {
  r3s1: `${LOCO}/night/feel/out/r3s1/play.jsonl`,
  r3s2: `${LOCO}/night/feel/out/r3s2/play.jsonl`,
  r3s1b: `${LOCO}/night/feel/out/r3s1b/play.jsonl`,
};
export const BUILD = { r3s1: 'A', r3s2: 'B', r3s1b: 'A' };

export function load(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { header: lines.find((l) => l.type === 'header'), frames: lines.filter((l) => l.type === 'frame') };
}

export const wrap = (d) => { let r = ((d % 360) + 540) % 360 - 180; return r === -180 ? 180 : r; };
export const deg = (r) => (r * 180) / Math.PI;
/** SDK yaw (0 = +z, clockwise towards +x) of a horizontal vector. */
export const yawOf = (x, z) => deg(Math.atan2(x, z));
/** Input direction relative to the camera (deg), null without a direction key. */
export const inYaw = (f) => (Math.abs(f.in.fwd) + Math.abs(f.in.right) > 0.01 ? yawOf(f.in.right, f.in.fwd) : null);
/** World yaw the keys ask for: camera yaw + key direction. */
export const worldInYaw = (f) => { const a = inYaw(f); return a == null ? null : wrap(f.extra.cam.yaw + a); };
export const hspeed = (v) => Math.hypot(v[0], v[2]);

// Locomotion Track geometry (sdk7-test-scenes scenes/20,40-locomotion-track/src/layout.ts at 04e0978)
export const LEDGES = [[0.5, 2], [1, 8], [2, 14], [3, 20], [4.7, 26], [10, 32]];
export const RISERS = [0.1, 0.2, 0.3, 0.35, 0.4, 0.5, 0.6];
export const SLOPES = [10, 20, 30, 40, 45, 46, 47, 50, 60, 70, 80];
export function zone(p) {
  const [x, y, z] = p;
  if (x < 128) return 'track';
  for (const [h, z0] of LEDGES) if (z >= z0 - 0.3 && z <= z0 + 4.3 && x >= 129.7 && x <= 140.3) return `ledge${h}`;
  for (let i = 0; i < RISERS.length; i++) { const z0 = 40 + 4 * i; if (z >= z0 - 0.3 && z <= z0 + 3.3 && x >= 129.7 && x <= 134.8) return `stairs${RISERS[i]}`; }
  for (let i = 0; i < SLOPES.length; i++) {
    const z0 = 70 + 2.8 * i, a = (SLOPES[i] * Math.PI) / 180, bottom = 148 - 3.2 / Math.tan(a);
    if (z >= z0 - 0.3 && z <= z0 + 2.7 && x >= bottom - 0.3 && x < 148) return `slope${SLOPES[i]}`;
  }
  if (x >= 148 && x <= 152.3 && z >= 69.7 && z <= 100.7) return 'plateau';
  if (z >= 102.7 && z <= 127.3 && x >= 149 && x <= 151.5) return x < 150.25 ? 'wallW' : 'wallE';
  return 'side';
}
