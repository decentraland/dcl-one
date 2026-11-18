// Landing stun after the engine places the avatar (teleport / movePlayerTo), offline: the real movement scene at a
// steady 60 fps with a reply each frame, the engine's collide-and-slide on a 2D lane (worlds.ts), W held throughout.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx ledge-wall/teleport.ts --scene <src> [--const K=v,...]
// Cases: placed in the air 20 / 9 / 5 m above flat ground; placed on top of a 20 m ledge, then walking off it;
// a 10 m walk-off without placement (control). Stun = the longest stretch without horizontal motion within 1.2 s of
// the landing, W held.
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { GeoScene } from '../stairs-slopes/geoscene.ts';
import { groundHeight, move, type World } from '../stairs-slopes/geo.ts';
import { flatWorld, ledgeWorld } from './worlds.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
type V3 = { x: number; y: number; z: number };

function run(w: World, start: V3, placeAt: V3 | null, walkFrom: number) {
  const inst = new GeoScene(code, {});
  inst.world = w;
  inst.cameraYaw = -90; inst.playerYaw = -90; // W walks toward -x
  const pos = { ...start };
  let applied: V3 = { x: 0, y: 0, z: 0 }, req: V3 | undefined, act: V3 | undefined;
  const dt = 1 / 60;
  let landT = -1, stun = 0, run = 0, placedT = -1, top = -Infinity;
  for (let i = 0; i < 60 * 9; i++) {
    const t = i * dt;
    let placed = false;
    if (placeAt && placedT < 0 && t >= 1) { Object.assign(pos, placeAt); placedT = t; placed = true; req = undefined; act = undefined; }
    inst.playerPos = { ...pos }; inst.rayPos = { ...pos };
    inst.input = { fwd: t >= walkFrom ? 1 : 0, right: 0, walk: false, sprint: false, jump: false };
    inst.info = { stepTime: dt, previousStepTime: dt, requestedVelocity: placed ? undefined : req, actualVelocity: placed ? undefined : act };
    const rep = inst.tick(dt);
    applied = placed ? { x: 0, y: 0, z: 0 } : { ...rep.velocity };
    inst.playerYaw = -rep.orientation;
    const x0 = pos.x, y0 = pos.y;
    if (applied.x || applied.y) { const [nx, ny] = move(w, [pos.x, pos.y], [applied.x, applied.y], dt); pos.x = nx; pos.y = Math.max(0, ny); }
    req = { ...applied }; act = { x: (pos.x - x0) / dt, y: (pos.y - y0) / dt, z: 0 };
    if (placedT >= 0 || !placeAt) top = Math.max(top, pos.y);
    const g = groundHeight(w, [pos.x, pos.y]) <= 0.01 && pos.y < 0.01;
    if (landT < 0 && g && t > Math.max(1, walkFrom) + 0.05 && top > 1) landT = t;
    if (landT >= 0 && t > landT && t < landT + 1.2) {
      // the longest stretch without horizontal motion within 1.2 s of the landing
      run = Math.abs(pos.x - x0) / dt < 0.05 ? run + 1 : 0;
      stun = Math.max(stun, run);
    }
  }
  return { landT, drop: top, stun: stun * dt };
}

const cases: [string, World, V3, V3 | null, number][] = [
  ['placed 20 m up in the air over flat ground', flatWorld(), { x: 100, y: 0, z: 0 }, { x: 100, y: 20, z: 0 }, 0.5],
  ['placed 9 m up in the air over flat ground', flatWorld(), { x: 100, y: 0, z: 0 }, { x: 100, y: 9, z: 0 }, 0.5],
  ['placed 5 m up in the air over flat ground', flatWorld(), { x: 100, y: 0, z: 0 }, { x: 100, y: 5, z: 0 }, 0.5],
  ['placed on a 20 m ledge, walking off it', ledgeWorld(20), { x: 120, y: 0, z: 0 }, { x: 132, y: 20, z: 0 }, 1.5],
  ['10 m walk-off, no placement (control)', ledgeWorld(10), { x: 132, y: 10, z: 0 }, null, 1.0],
];
for (const [name, w, s, p, wf] of cases) {
  const r = run(w, s, p, wf);
  console.log(`${name.padEnd(46)} drop ${r.drop.toFixed(2)} m, landed ${r.landT.toFixed(2)} s, stun ${r.stun.toFixed(2)} s`);
}
