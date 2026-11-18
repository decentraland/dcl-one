const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// wmt3: facing parity, Unity vs Bevy, from recorded traces (offline).
// Pairs every Unity trace with the newest Bevy trace of the same scenario and repeat, aligns by t, and reports:
//  A) per-state yaw gap Unity-vs-Bevy (same input, same camera);
//  B) per-client, per-state |yaw - keys| and |yaw - move heading| (move = vel - vel_external);
//  C) key releases: residual |yaw - last keyed heading| at release and the yaw turned in the next 0.5 s;
//  D) stun windows (Bevy: locomotion.stunned; Unity: landing after a drop > 8 m, 0.75 s): yaw turned while keys held.
//   node facing.mjs [rootDir]
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2] || LAB + '/traces';
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const deg = (r) => r * 180 / Math.PI;
const q = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
const fmt = (a) => a.length ? `n ${String(a.length).padStart(5)} p50 ${q(a, .5).toFixed(1).padStart(5)} p90 ${q(a, .9).toFixed(1).padStart(5)} max ${a.reduce((m, v) => Math.max(m, v), 0).toFixed(1).padStart(5)}` : 'n     0';

function walk(d, out) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith('_')) walk(p, out); } else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
const files = walk(root, []);
const traces = [];
for (const f of files) {
  let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
  const lines = txt.split('\n');
  let h; try { h = JSON.parse(lines[0]); } catch { continue; }
  if (h.type !== 'header') continue;
  const F = [];
  for (const l of lines) if (l.startsWith('{"type":"frame"')) { try { F.push(JSON.parse(l)); } catch {} }
  if (F.length < 10 || F[0].yaw_avatar === undefined) continue;
  traces.push({ f, h, F, client: h.client, scen: h.scenario, rep: h.extra?.repeat ?? 1 });
}

const keysDir = (fr) => (fr.in.fwd || fr.in.right) ? fr.yaw_camera + deg(Math.atan2(fr.in.right, fr.in.fwd)) : null;
const moveHead = (fr) => {
  if (!fr.vel) return null;
  const ext = fr.extra?.vel_external || [0, 0, 0];
  const mx = fr.vel[0] - ext[0], mz = fr.vel[2] - ext[2];
  return Math.hypot(mx, mz) > 0.3 ? deg(Math.atan2(mx, mz)) : null;
};
function state(fr) {
  const L = fr.extra?.locomotion;
  const glide = L ? L.glide : fr.extra?.glide;
  if (glide && glide !== 'closed') return glide;
  return fr.grounded ? 'ground' : 'air';
}

// ---------- B, C, D per client
const B = {}, C = { unity: [], bevy: [] }, D = { unity: [], bevy: [] };
for (const T of traces) {
  const { F, client } = T;
  let lastHead = null, lastKeyed = false, topY = -Infinity, wasGround = true, stunUntil = -1;
  for (let i = 0; i < F.length; i++) {
    const fr = F[i], st = state(fr), k = keysDir(fr), h = moveHead(fr);
    const key = `${client}|${st}|${k !== null ? 'keys' : 'nokeys'}`;
    B[key] ??= { yk: [], yh: [] };
    if (k !== null) B[key].yk.push(Math.abs(wrap(fr.yaw_avatar - k)));
    if (h !== null) B[key].yh.push(Math.abs(wrap(fr.yaw_avatar - h)));
    // C: release
    if (lastKeyed && k === null && lastHead !== null) {
      const err0 = Math.abs(wrap(F[i - 1].yaw_avatar - lastHead));
      let j = i, turned = 0;
      while (j + 1 < F.length && F[j + 1].t - fr.t <= 0.5 && keysDir(F[j + 1]) === null) { turned += Math.abs(wrap(F[j + 1].yaw_avatar - F[j].yaw_avatar)); j++; }
      if (F[j].t - fr.t >= 0.3) C[client].push({ f: T.f, t: fr.t, st, err0, turned, err1: Math.abs(wrap(F[j].yaw_avatar - lastHead)) });
    }
    if (k !== null && h !== null) lastHead = h;
    lastKeyed = k !== null;
    // D: stun
    let stunned = false;
    if (client === 'bevy') stunned = !!fr.extra?.locomotion?.stunned;
    else {
      if (!fr.grounded) topY = Math.max(topY, fr.pos[1]);
      if (fr.grounded && !wasGround && topY - fr.pos[1] > 8) stunUntil = fr.t + 0.75;
      if (fr.grounded) topY = fr.pos[1];
      if (st === 'gliding') topY = fr.pos[1];
      wasGround = fr.grounded;
      stunned = fr.t < stunUntil;
    }
    if (stunned && i > 0) D[client].push({ f: T.f, t: fr.t, keys: k !== null, step: Math.abs(wrap(fr.yaw_avatar - F[i - 1].yaw_avatar)), keyErr: k !== null ? Math.abs(wrap(fr.yaw_avatar - k)) : null });
  }
}

console.log('== B: |yaw - keys| / |yaw - move heading| by client and state (all traces) ==');
for (const k of Object.keys(B).sort()) console.log(`${k.padEnd(28)} yaw-keys ${fmt(B[k].yk)} | yaw-heading ${fmt(B[k].yh)}`);

console.log('\n== C: key release (residual to last keyed heading at release, yaw turned in next <=0.5 s, residual after) ==');
for (const c of ['unity', 'bevy']) {
  const big = C[c].filter((r) => r.err0 > 10);
  console.log(`${c}: releases ${C[c].length}, with residual >10 deg: ${big.length}; of these: turned ${fmt(big.map((r) => r.turned))}; residual after ${fmt(big.map((r) => r.err1))}`);
  for (const r of big.slice(0, 6)) console.log(`   ${path.relative(root, r.f)} t ${r.t.toFixed(2)} ${r.st} err0 ${r.err0.toFixed(0)} turned ${r.turned.toFixed(0)} err1 ${r.err1.toFixed(0)}`);
}

console.log('\n== D: stun frames: yaw step per frame (keys held) ==');
for (const c of ['unity', 'bevy']) {
  const kd = D[c].filter((r) => r.keys);
  const files = new Set(D[c].map((r) => r.f));
  console.log(`${c}: stun frames ${D[c].length} in ${files.size} traces; with keys ${kd.length}: step ${fmt(kd.map((r) => r.step))}, total turned ${kd.reduce((s, r) => s + r.step, 0).toFixed(0)} deg`);
}

// ---------- A: paired
console.log('\n== A: paired Unity vs Bevy (same scenario+repeat, newest Bevy), |yawU - yawB| by Unity state ==');
const bevyBy = {};
for (const T of traces.filter((t) => t.client === 'bevy')) {
  const k = `${T.scen}|${T.rep}`;
  if (!bevyBy[k] || (T.h.started_utc || '') > (bevyBy[k].h.started_utc || '')) bevyBy[k] = T;
}
const A = {}; const per = [];
for (const U of traces.filter((t) => t.client === 'unity')) {
  const Bv = bevyBy[`${U.scen}|${U.rep}`];
  if (!Bv) continue;
  let j = 0; const gaps = [];
  for (const fr of U.F) {
    while (j + 1 < Bv.F.length && Bv.F[j + 1].t <= fr.t) j++;
    const g = Math.abs(wrap(fr.yaw_avatar - Bv.F[j].yaw_avatar));
    const k = `${state(fr)}|${keysDir(fr) !== null ? 'keys' : 'nokeys'}`;
    (A[k] ??= []).push(g); gaps.push(g);
  }
  per.push({ s: U.scen, rep: U.rep, u: U.f, b: Bv.f, ver: Bv.h.client_version, mean: mean(gaps), max: gaps.reduce((m, v) => Math.max(m, v), 0), over30: gaps.filter((g) => g > 30).length });
}
for (const k of Object.keys(A).sort()) console.log(`${k.padEnd(18)} ${fmt(A[k])}`);
per.sort((a, b) => b.mean - a.mean);
console.log(`pairs ${per.length}; worst 25 by mean gap:`);
for (const p of per.slice(0, 25)) console.log(`  ${p.s.padEnd(46)} r${p.rep} mean ${p.mean.toFixed(1).padStart(5)} max ${p.max.toFixed(0).padStart(4)} >30: ${String(p.over30).padStart(3)}  bevy ${p.ver.replace(/^.*bevy-web-|^.*\(/, '').slice(0, 9)}`);

// ---------- E: frames where the keys and the move heading disagree by > 30 deg (course lags the keys)
console.log('\n== E: keys vs heading > 30 deg: which one the avatar faces ==');
const E = {};
for (const T of traces) for (const fr of T.F) {
  const k = keysDir(fr), h = moveHead(fr);
  if (k === null || h === null || Math.abs(wrap(k - h)) <= 30) continue;
  const key = `${T.client}|${state(fr)}`;
  (E[key] ??= { yk: [], yh: [], files: new Set() });
  E[key].yk.push(Math.abs(wrap(fr.yaw_avatar - k))); E[key].yh.push(Math.abs(wrap(fr.yaw_avatar - h))); E[key].files.add(T.f);
}
for (const k of Object.keys(E).sort()) console.log(`${k.padEnd(16)} traces ${String(E[k].files.size).padStart(4)} | yaw-keys ${fmt(E[k].yk)} | yaw-heading ${fmt(E[k].yh)}`);

// ---------- A2: paired by scenario + fps + repeat, same start yaw (|dyaw0| < 5)
console.log('\n== A2: paired by scenario+fps+repeat with matching start yaw ==');
const fpsOf = (T) => T.h.fps_target;
const bev2 = {};
for (const T of traces.filter((t) => t.client === 'bevy')) {
  const k = `${T.scen}|${fpsOf(T)}|${T.rep}|${Math.round(T.F[0].yaw_camera)}`;
  if (!bev2[k] || (T.h.started_utc || '') > (bev2[k].h.started_utc || '')) bev2[k] = T;
}
const A2 = {}; const per2 = [];
for (const U of traces.filter((t) => t.client === 'unity')) {
  const Bv = bev2[`${U.scen}|${fpsOf(U)}|${U.rep}|${Math.round(U.F[0].yaw_camera)}`];
  if (!Bv || Math.abs(wrap(U.F[0].yaw_avatar - Bv.F[0].yaw_avatar)) > 5) continue;
  let j = 0; const gaps = [];
  for (const fr of U.F) {
    while (j + 1 < Bv.F.length && Bv.F[j + 1].t <= fr.t) j++;
    const g = Math.abs(wrap(fr.yaw_avatar - Bv.F[j].yaw_avatar));
    (A2[`${state(fr)}|${keysDir(fr) !== null ? 'keys' : 'nokeys'}`] ??= []).push(g); gaps.push(g);
  }
  per2.push({ s: U.scen, fps: fpsOf(U), rep: U.rep, mean: mean(gaps), max: gaps.reduce((m, v) => Math.max(m, v), 0), over30: gaps.filter((g) => g > 30).length, ver: Bv.h.client_version });
}
for (const k of Object.keys(A2).sort()) console.log(`${k.padEnd(18)} ${fmt(A2[k])}`);
per2.sort((a, b) => b.mean - a.mean);
console.log(`pairs ${per2.length}; worst 30 by mean gap:`);
for (const p of per2.slice(0, 30)) console.log(`  ${p.s.padEnd(46)} fps${p.fps} r${p.rep} mean ${p.mean.toFixed(1).padStart(5)} max ${p.max.toFixed(0).padStart(4)} >30: ${String(p.over30).padStart(3)}  bevy ${p.ver.replace(/^.*bevy-web-|^.*\(/, '').slice(0, 9)}`);
