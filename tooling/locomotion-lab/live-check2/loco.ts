const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// extra.locomotion (the scene's LOCO line, latest per frame) vs the motion in a Bevy trace root (ledge, wall, hard-landing).
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx live-check2/loco.ts <root rel.> [tag] -> live-check2/out/loco-<tag>.txt
// Checks (LOCO lags the frame by the reply delay: a mismatch counts only outside LAG frames of a change on either side):
//  grounded  vs the capsule's distance to the lane ground (geo groundHeight, <= 0.05 m) and not rising/falling (|vy| < 0.5)
//  gait      vs the frame's input (idle / run = sprint / walk / jog)
//  jumps     each launch (vy > 1 m/s from rest or falling): jump_count must step 0->1 (ground/coyote) or 1->2 (air);
//            each 0->1 step without a launch must be a walk-off past the grace window; reset to 0 on landing
//  stun      stunned spans: preceding drop (top since the ground - landing) > 8 m, length vs 0.76 s, horizontal
//            displacement during it; landings > 8 m without a stun
//  sliding   frames with sliding true, where
import * as fs from 'node:fs';
import * as path from 'node:path';
import { groundHeight } from '../stairs-slopes/geo.ts';
import { worldFor } from '../ledge-wall/worlds.ts';

const ROOT = LAB;
const [root, tag = 'live'] = process.argv.slice(2);
const LAG = 4;
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name.startsWith('_') ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
const out: string[] = [];
const agg: any = { traces: 0, frames: 0, gMis: 0, gMisFiles: new Map(), gaitMis: 0, gaitMisFiles: new Map(), launches: 0, jOk: 0, jBad: [] as string[], walkoffSteps: 0, stepNoLaunch: [] as string[],
  resetBad: [] as string[], stuns: [] as any[], missedStun: [] as string[], slide: new Map(), glide: new Map(), noLoco: 0, tBack: 0 };
for (const suite of ['ledge', 'wall', 'hard-landing']) {
  for (const f of walk(`${ROOT}/${root}/${suite}`).sort()) {
    const L = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const h = L[0], fr = L.filter((l: any) => l.type === 'frame');
    const id = path.basename(f).replace(/\.jsonl$/, '');
    const w = worldFor(h.scenario);
    const lo = fr.map((x: any) => x.extra?.locomotion);
    if (lo.some((x: any) => !x)) { agg.noLoco++; continue; }
    agg.traces++; agg.frames += fr.length;
    const vy = fr.map((x: any, i: number) => (i > 0 && x.dt > 0 ? (x.pos[1] - fr[i - 1].pos[1]) / x.dt : 0));
    const gh = fr.map((x: any) => groundHeight(w, [x.pos[0], x.pos[1]]));
    const hg = fr.map((_: any, i: number) => gh[i] <= 0.05 && Math.abs(vy[i]) < 0.5);
    const near = (A: any[], i: number) => { for (let k = Math.max(1, i - LAG); k <= Math.min(A.length - 1, i + LAG); k++) if (A[k] !== A[k - 1]) return true; return false; };
    const lg = lo.map((x: any) => x.grounded);
    for (let i = 0; i < fr.length; i++) {
      if (i > 0 && lo[i].t < lo[i - 1].t) agg.tBack++;
      if (lg[i] !== hg[i] && !near(hg, i) && !near(lg, i)) { agg.gMis++; agg.gMisFiles.set(id, [...(agg.gMisFiles.get(id) ?? []), `${i}:${lg[i] ? 'G' : 'a'}/${hg[i] ? 'G' : 'a'} y${fr[i].pos[1].toFixed(2)} gh${gh[i].toFixed(2)} vy${vy[i].toFixed(1)}`]); }
      const inp = fr[i].in, want = inp.fwd === 0 && inp.right === 0 ? 'idle' : inp.sprint ? 'run' : inp.walk ? 'walk' : 'jog';
      const gaits = fr.map((x: any) => x.in.fwd === 0 && x.in.right === 0 ? 'idle' : x.in.sprint ? 'run' : x.in.walk ? 'walk' : 'jog');
      if (lo[i].gait !== want && !near(gaits, i) && !near(lo.map((x: any) => x.gait), i)) { agg.gaitMis++; agg.gaitMisFiles.set(id, (agg.gaitMisFiles.get(id) ?? 0) + 1); }
      if (lo[i].sliding) agg.slide.set(id, [...(agg.slide.get(id) ?? []), i]);
      if (lo[i].glide !== 'closed') agg.glide.set(id, (agg.glide.get(id) ?? 0) + 1);
    }
    // launches by motion
    const launches: number[] = [];
    for (let i = 1; i < fr.length; i++) if (vy[i] > 1 && vy[i - 1] <= 1 && !(vy[i - 1] > 0.5 && i > 1 && vy[i - 2] > 1)) launches.push(i);
    // each launch: the jump_count step that belongs to it is the last step in [launch - 20 frames, launch + LAG]
    // (an air jump steps at its press and launches after the hover)
    const usedSteps = new Set<number>();
    for (const i of launches) {
      agg.launches++;
      let s = -1;
      for (let k = Math.max(1, i - 20); k <= Math.min(fr.length - 1, i + LAG); k++) if (lo[k].jump_count > lo[k - 1].jump_count) s = k;
      const pre = s > 0 ? lo[s - 1].jump_count : lo[i].jump_count, after = s > 0 ? lo[s].jump_count : pre;
      const press = fr.findLastIndex((x: any, k: number) => k <= i && k > 0 && x.in.jump && !fr[k - 1].in.jump);
      const kind = after === 2 ? 'air' : 'ground/coyote';
      (agg.lagLaunch ??= {})[kind] ??= []; if (s > 0 && press >= 0) agg.lagLaunch[kind].push({ stepAfterPress: fr[s].t - fr[press].t, launchAfterStep: fr[i].t - fr[s].t });
      const ok = s > 0 && after === pre + 1 && (after === 1 || after === 2);
      if (s > 0) usedSteps.add(s);
      if (ok) agg.jOk++; else agg.jBad.push(`${id} f${i} t${fr[i].t.toFixed(2)} count ${pre}->${after} y${fr[i].pos[1].toFixed(2)} gh${gh[i - 1].toFixed(2)}`);
    }
    // jump_count steps without a launch: walk-offs (fall past grace); reset on landing
    for (let i = 1; i < fr.length; i++) {
      const a = lo[i - 1].jump_count, b = lo[i].jump_count;
      if (b > a && !usedSteps.has(i)) {
        if (a === 0 && b === 1 && gh[i] > 0.05) {
          agg.walkoffSteps++;
          // time since the last height-grounded frame
          let g = i; while (g > 0 && !hg[g]) g--;
          (agg.walkoffDt ??= []).push(fr[i].t - fr[g].t); (agg.walkoffList ??= []).push(`${id} f${i} +${(fr[i].t - fr[g].t).toFixed(3)} s`);
        } else agg.stepNoLaunch.push(`${id} f${i} ${a}->${b} gh${gh[i].toFixed(2)}`);
      }
      if (b === 0 && a > 0 && !lo[i].grounded) agg.resetBad.push(`${id} f${i} reset in the air`);
    }
    // stun spans
    let lastG = 0, top = fr[0].pos[1];
    const lands: { i: number; drop: number }[] = [];
    for (let i = 1; i < fr.length; i++) {
      if (gh[i] <= 0.05 && gh[i - 1] > 0.05) { lands.push({ i, drop: top - fr[i].pos[1] }); top = fr[i].pos[1]; }
      else if (gh[i] <= 0.05) top = fr[i].pos[1];
      else top = Math.max(top, fr[i].pos[1]);
    }
    const spans: [number, number][] = [];
    for (let i = 0; i < fr.length; i++) if (lo[i].stunned && (i === 0 || !lo[i - 1].stunned)) { let j = i; while (j < fr.length && lo[j].stunned) j++; spans.push([i, j]); }
    for (const [i, j] of spans) {
      const land = lands.filter((l) => l.i <= i + 1).at(-1);
      const len = (j < fr.length ? fr[j].t : fr.at(-1).t) - fr[i].t;
      const hx = Math.hypot(fr[Math.min(j, fr.length - 1)].pos[0] - fr[i].pos[0], fr[Math.min(j, fr.length - 1)].pos[2] - fr[i].pos[2]);
      // horizontal motion inside the span, excluding its first and last LAG frames
      let mid = 0; for (let k = i + LAG; k < j - LAG; k++) mid += Math.hypot(fr[k].pos[0] - fr[k - 1].pos[0], fr[k].pos[2] - fr[k - 1].pos[2]);
      const tick0 = lo[i].t, tick1 = j < fr.length ? lo[j].t : null;
      agg.stuns.push({ id, startF: i, landF: land?.i, onsetAfterLand: land ? fr[i].t - fr[land.i].t : null, drop: land?.drop, len, ticks: tick1 != null ? tick1 - tick0 : null, hx, mid, open: j >= fr.length });
    }
    for (const l of lands) if (l.drop > 8.05 && !spans.some(([i]) => i >= l.i - LAG && i <= l.i + 2 * LAG)) agg.missedStun.push(`${id} land f${l.i} drop ${l.drop.toFixed(2)}`);
    for (const [i] of spans) { const l = lands.filter((x) => x.i <= i + 1).at(-1); if (!l || l.drop < 7.95) agg.missedStun.push(`${id} stun at f${i} after drop ${l?.drop.toFixed(2)}`); }
  }
}
const q = (A: number[], p: number) => { const s = [...A].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r = (x: number | null | undefined, d = 2) => (x == null ? '-' : x.toFixed(d));
out.push(`LOCO vs motion: ${root} (${agg.traces} traces with extra.locomotion, ${agg.noLoco} without, ${agg.frames} frames; lag tolerance ${LAG} frames)`);
out.push(`tick t going back: ${agg.tBack}`);
out.push(`grounded: ${agg.gMis} frames differ from height outside transitions (${agg.gMisFiles.size} traces)`);
for (const [k, v] of agg.gMisFiles) out.push(`  ${k}: ${v.length} frames, e.g. ${v.slice(0, 4).join(' | ')}`);
out.push(`gait: ${agg.gaitMis} frames differ from input outside changes (${agg.gaitMisFiles.size} traces)${agg.gaitMisFiles.size ? ': ' + [...agg.gaitMisFiles].map(([k, v]) => `${k} ${v}`).join(', ') : ''}`);
out.push(`jumps: ${agg.jOk}/${agg.launches} launches step jump_count by 1 (to 1 or 2)`);
for (const x of agg.jBad) out.push(`  bad: ${x}`);
for (const [k, A] of Object.entries(agg.lagLaunch ?? {}) as any) out.push(`  ${k} (${A.length}): step after press s ${r(q(A.map((a: any) => a.stepAfterPress), 0), 3)}..${r(q(A.map((a: any) => a.stepAfterPress), 1), 3)} (p50 ${r(q(A.map((a: any) => a.stepAfterPress), 0.5), 3)}), launch after step s ${r(q(A.map((a: any) => a.launchAfterStep), 0), 3)}..${r(q(A.map((a: any) => a.launchAfterStep), 1), 3)}`);
out.push(`walk-off 0->1 steps (no launch): ${agg.walkoffSteps}, time after the last grounded frame p0 ${r(q(agg.walkoffDt ?? [0], 0), 3)} p50 ${r(q(agg.walkoffDt ?? [0], 0.5), 3)} max ${r(q(agg.walkoffDt ?? [0], 1), 3)} s`);
for (const x of (agg.walkoffList ?? []).filter((x: string) => +x.split('+')[1].split(' ')[0] < 0.13)) out.push(`  early: ${x}`);
for (const x of agg.stepNoLaunch) out.push(`  other step: ${x}`);
for (const x of agg.resetBad) out.push(`  ${x}`);
const S = agg.stuns;
out.push(`stun spans: ${S.length}; length s p0 ${r(q(S.map((s: any) => s.len), 0))} p50 ${r(q(S.map((s: any) => s.len), 0.5))} max ${r(q(S.map((s: any) => s.len), 1))}; in ticks ${[...new Set(S.map((s: any) => s.ticks))].join(',')}; onset after the landing frame s ${r(q(S.map((s: any) => s.onsetAfterLand ?? 0), 0), 3)}..${r(q(S.map((s: any) => s.onsetAfterLand ?? 0), 1), 3)}; drop m ${r(q(S.map((s: any) => s.drop ?? 0), 0))}..${r(q(S.map((s: any) => s.drop ?? 0), 1))}; horizontal travel inside (minus ${LAG} frames each end) max ${r(Math.max(...S.map((s: any) => s.mid)), 3)} m`);
for (const s of S) out.push(`  ${s.id.padEnd(46)} land f${s.landF} stun f${s.startF} +${r(s.onsetAfterLand, 3)} s, drop ${r(s.drop)}, ${r(s.len)} s, ${s.ticks} ticks, inside ${r(s.mid, 3)} m${s.open ? ' (open at end)' : ''}`);
out.push(`stun without an 8 m drop / 8 m landing without a stun: ${agg.missedStun.length}`);
for (const x of agg.missedStun) out.push(`  ${x}`);
out.push(`sliding true: ${agg.slide.size} traces`);
for (const [k, v] of agg.slide) out.push(`  ${k}: frames ${v.length} (${v[0]}..${v.at(-1)})`);
out.push(`glide not closed: ${agg.glide.size} traces${agg.glide.size ? ': ' + [...agg.glide].map(([k, v]) => `${k} ${v}`).join(', ') : ''}`);
fs.writeFileSync(`${ROOT}/live-check2/out/loco-${tag}.txt`, out.join('\n') + '\n');
console.log(out.join('\n'));
