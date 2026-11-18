// node episodes.mjs [--json out.json]: candidate episodes of the round-3 free runs (Kata qmt7 item 1).
// Kinds: blocked (keys held, the body stops: wall / ledge face / step side / steep slope), stairs (grounded on a stair
// lane, y changing), slope (on a ramp; sliding), drop (airborne from >= 0.4 m to lower ground; walk-off or jump-off),
// chain (jump -> air jump -> glide -> landing -> >= 1 s on the ground, the 8k5c chain), glide-stairs (gliding over a
// stair lane), stun (hard landing), turn (grounded, >= 5 m/s, key world direction turns >= 135 deg within 0.12 s).
import fs from 'node:fs';
import { RUNS, load, zone, hspeed, worldInYaw, wrap } from './lib.mjs';

const out = [];
for (const [run, file] of Object.entries(RUNS)) {
  const { frames: F } = load(file);
  const n = F.length;
  const L = (k) => F[k].extra.locomotion ?? {};
  const act = (k) => (k ? [(F[k].pos[0] - F[k - 1].pos[0]) / F[k].dt, (F[k].pos[2] - F[k - 1].pos[2]) / F[k].dt] : [0, 0]);
  const req = (k) => F[k].extra.vel_requested;
  const camRange = (a, b) => { let lo = 0, hi = 0; const c0 = F[a].extra.cam.yaw; for (let k = a; k <= b; k++) { const d = wrap(F[k].extra.cam.yaw - c0); lo = Math.min(lo, d); hi = Math.max(hi, d); } return +(hi - lo).toFixed(1); };
  const add = (kind, a, b, what) => out.push({ run, kind, t0: +F[a].t.toFixed(2), t1: +F[b].t.toFixed(2), i0: a, i1: b, zone: zone(F[a].pos), pos0: F[a].pos.map((x) => +x.toFixed(2)), camRange: camRange(a, b), what });

  // blocked: a direction key held, grounded, not stunned, the body (nearly) still for >= 0.2 s (the Bevy scene drops
  // its request against an obstacle, so the request is not a usable signal)
  for (let k = 1; k < n; k++) {
    const blk = (j) => j > 0 && F[j].grounded && !L(j).stunned && Math.abs(F[j].in.fwd) + Math.abs(F[j].in.right) > 0.01 && Math.hypot(...act(j)) < 0.5;
    if (!blk(k)) continue;
    let e = k; while (e + 1 < n && blk(e + 1)) e++;
    if (F[e].t - F[k].t >= 0.2) add('blocked', Math.max(0, k - 30), Math.min(n - 1, e + 30), `${zone(F[k].pos)} y ${F[k].pos[1].toFixed(2)} keys ${F[k].in.fwd.toFixed(1)},${F[k].in.right.toFixed(1)} world ${worldInYaw(F[k]).toFixed(0)} still ${(F[e].t - F[k].t).toFixed(2)} s`);
    k = e;
  }
  // stairs / slope stretches
  for (const kind of ['stairs', 'slope']) {
    for (let k = 0; k < n; k++) {
      if (!zone(F[k].pos).startsWith(kind)) continue;
      let e = k; while (e + 1 < n && zone(F[e + 1].pos).startsWith(kind)) e++;
      const ys = F.slice(k, e + 1).map((f) => f.pos[1]);
      const slide = F.slice(k, e + 1).filter((_, j) => L(k + j).sliding).length;
      const gr = F.slice(k, e + 1).filter((f) => f.grounded).length;
      if (F[e].t - F[k].t >= 0.3 && Math.max(...ys) - Math.min(...ys) > 0.25)
        add(kind, k, e, `${zone(F[k].pos)}..${zone(F[e].pos)} y ${ys[0].toFixed(2)}->${ys[ys.length - 1].toFixed(2)} (max ${Math.max(...ys).toFixed(2)}) grounded ${gr}/${e - k + 1} slide ${slide} gait ${L(k).gait}`);
      k = e;
    }
  }
  // airborne segments
  for (let k = 1; k < n; k++) {
    if (F[k].grounded || !F[k - 1].grounded) continue;
    let e = k; while (e + 1 < n && !F[e + 1].grounded) e++;
    const land = Math.min(e + 1, n - 1);
    const y0 = F[k - 1].pos[1], y1 = F[land].pos[1];
    const seg = F.slice(k, land + 1);
    const presses = F.slice(k - 2 < 0 ? 0 : k - 2, land + 1).filter((f, j, arr) => j && f.in.jump && !arr[j - 1].in.jump).length;
    const maxJc = Math.max(...seg.map((_, j) => L(k + j).jump_count ?? 0));
    const glided = seg.some((_, j) => L(k + j).glide === 'gliding');
    const glideStairs = seg.some((f, j) => L(k + j).glide === 'gliding' && zone(f.pos).startsWith('stairs'));
    const apex = Math.max(...seg.map((f) => f.pos[1]));
    // ground after landing
    let g = land; while (g + 1 < n && F[g + 1].grounded) g++;
    const groundAfter = F[g].t - F[land].t;
    const runAfter = F.slice(land, g + 1).some((f) => hspeed(f.vel) > 6);
    const desc = `${zone(F[k - 1].pos)} y ${y0.toFixed(2)} -> ${zone(F[land].pos)} y ${y1.toFixed(2)} apex ${apex.toFixed(2)} air ${(F[land].t - F[k].t).toFixed(2)} s presses ${presses} jc ${maxJc} glide ${glided ? 'yes' : 'no'} ground-after ${groundAfter.toFixed(2)} s`;
    if (y0 - y1 >= 0.4) add(presses ? 'drop-jump' : 'drop', k - 1, land, desc);
    if (maxJc >= 2 && glided && groundAfter >= 1 && runAfter) add('chain', k - 1, Math.min(g, land + 90), desc);
    if (glideStairs) add('glide-stairs', k - 1, land, desc);
    k = e;
  }
  // stun
  for (let k = 1; k < n; k++) if (L(k).stunned && !L(k - 1).stunned) {
    let e = k; while (e + 1 < n && L(e + 1).stunned) e++;
    let a = k; while (a > 0 && !F[a - 1].grounded) a--; // takeoff
    let b = a; while (b > 0 && F[b - 1].grounded === false) b--;
    add('stun', Math.max(0, a - 1), e, `stun ${(F[e].t - F[k].t).toFixed(2)} s at ${zone(F[k].pos)} y ${F[k].pos[1].toFixed(2)}, from y ${Math.max(...F.slice(Math.max(0, k - 240), k).map((f) => f.pos[1])).toFixed(2)} (last 4 s)`);
  }
  // slide along an obstacle: grounded, >= 2 m/s, keys and camera steady, moving 25..80 deg off the key direction
  for (let k = 1; k < n; k++) {
    const off = (j) => { const w = worldInYaw(F[j]); const a = act(j); const sp = Math.hypot(a[0], a[1]); if (w == null || !F[j].grounded || sp < 2) return null; return wrap(Math.atan2(a[0], a[1]) * 180 / Math.PI - w); };
    const o = off(k); if (o == null || Math.abs(o) < 25 || Math.abs(o) > 80) continue;
    let e = k; while (e + 1 < n) { const o2 = off(e + 1); if (o2 == null || Math.abs(o2) < 20 || Math.abs(o2) > 85 || Math.sign(o2) !== Math.sign(o) || Math.abs(wrap(F[e + 1].extra.cam.yaw - F[k].extra.cam.yaw)) > 3) break; e++; }
    if (F[e].t - F[k].t >= 0.25) add('slide-along', Math.max(0, k - 45), Math.min(n - 1, e + 30), `${zone(F[k].pos)}..${zone(F[e].pos)} y ${F[k].pos[1].toFixed(2)} off ${o.toFixed(0)} deg for ${(F[e].t - F[k].t).toFixed(2)} s, keys ${F[k].in.fwd.toFixed(1)},${F[k].in.right.toFixed(1)}${F[k].in.sprint ? 'S' : ''}`);
    k = e;
  }
  // sharp turns
  for (let k = 8; k < n; k++) {
    const w = worldInYaw(F[k]); if (w == null || !F[k].grounded || hspeed(F[k].vel) < 5) continue;
    for (let j = k - 1; j >= 0 && F[k].t - F[j].t <= 0.12; j--) {
      const wj = worldInYaw(F[j]);
      if (wj != null && Math.abs(wrap(w - wj)) >= 135) { add('turn', j, Math.min(n - 1, k + 60), `key direction ${wj.toFixed(0)} -> ${w.toFixed(0)} at ${hspeed(F[k].vel).toFixed(1)} m/s, cam ${F[j].extra.cam.yaw.toFixed(0)} -> ${F[k].extra.cam.yaw.toFixed(0)}`); k += 30; break; }
    }
  }
}
const arg = process.argv.indexOf('--json');
if (arg > 0) fs.writeFileSync(process.argv[arg + 1], JSON.stringify(out, null, 1));
const counts = {};
for (const e of out) counts[`${e.run} ${e.kind}`] = (counts[`${e.run} ${e.kind}`] ?? 0) + 1;
console.log(counts);
for (const e of out) console.log(`${e.run.padEnd(5)} ${e.kind.padEnd(12)} ${String(e.t0).padStart(7)}-${String(e.t1).padEnd(7)} cam±${String(e.camRange).padEnd(5)} ${e.what}`);
