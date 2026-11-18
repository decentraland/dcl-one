// per-frame dump: real vs replayed vel_requested around the off frames
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, fitJson] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
let fit: any;
if (fitJson) { fit = JSON.parse(fitJson); t.setClock(fit.ratio ?? t.autoRatio, fit.ds ?? 1); t.setFit(fit.d0, fit.first, fit.phase); }
else fit = fitTrace(code, t);
console.log(JSON.stringify(fit));
(globalThis as any).__dbg = [];
const o = runBevy(code, {}, t.prof);
const DBG0: any[] = []; for (const e of (globalThis as any).__dbg) { if (e.v) { if (DBG0.length) DBG0[DBG0.length-1].vert = e; } else DBG0.push({ ...e }); }
const DBG = DBG0.slice(-o.ticks); let dk = 0;
const F = t.frames as any[];
const tk = (t.prof as any).ticks;
const dOf = new Map<number, number[]>(); tk.d.forEach((d: number, k: number) => { (dOf.get(d) ?? dOf.set(d, []).get(d)!).push(tk.r[k]); });
const f3 = (x: number) => x.toFixed(3).padStart(7);
let firstOff = -1;
for (let i = 0; i < t.n; i++) {
  const v = F[i].extra.vel_requested; const e = F[i].extra;
  const err = Math.hypot(o.vreq[2*i]-v[0], o.vy![i]-v[1], o.vreq[2*i+1]-v[2]);
  if (err > 1e-3 && firstOff < 0) firstOff = i;
  const mark = err > 1e-3 ? '*' : ' ';
  const dd = (dOf.get(i) ?? []).map(() => DBG[dk++]).map((x: any) => x && ` tt ${x.tickTime.toFixed(4)} st ${x.stepTime.toFixed(4)} lf ${x.lateFrames} adv ${x.tickAdvance.toFixed(4)} ratio ${x.ratio?.toFixed(2)} rd ${x.replyDelay}` + (x.vert ? ` | pre ${x.vert.vyPre?.toFixed(3)} post ${x.vert.vyPost?.toFixed(3)} model ${x.vert.model?.toFixed(3)} c ${x.vert.c?.toFixed(3)} err ${x.vert.err?.toFixed(4)} py ${x.vert.py?.toFixed(4)} my ${x.vert.my?.toFixed(4)} mvy ${x.vert.mvy?.toFixed(3)} vp ${x.vert.vpending?.toFixed(4)} ah ${x.vert.ahead?.toFixed(4)} hov ${x.vert.hoverReply?1:0} air ${x.vert.inAir?1:0}${x.vert.lastReplyAir?1:0}` : '')).join('|');
  console.log(`${mark}${String(i).padStart(3)} dt ${e && F[i].dt.toFixed(4)} j${F[i].in.jump?1:0} f${F[i].in.fwd} sent ${e.scene_sent==null?'   -  ':e.scene_sent.toFixed(2)} rd ${e.scene_redispatch?1:0} tick ${e.scene_tick} rf ${e.scene_reply_frames ?? '-'} late ${e.scene_reply_late==null?'  -  ':e.scene_reply_late.toFixed(2)} disp->r ${JSON.stringify(dOf.get(i) ?? [])} real ${f3(v[0])}${f3(v[1])}${f3(v[2])} rep ${f3(o.vreq[2*i])}${f3(o.vy![i])}${f3(o.vreq[2*i+1])} y ${(F[i].pos[1]-(t.header.extra?.start_pos ?? F[0].pos)[1]).toFixed(4)}/${o.y![i].toFixed(4)} jc ${e.locomotion?.jump_count} lt ${e.locomotion?.t} g ${e.locomotion?.glide}${dd}`);
}
console.log('firstOff', firstOff);
// real lateFrames per tick, from the trace: requested = applied on the frame before the dispatch; published = the tick's reply when visible
{
  const vis = (k: number) => { const ri = tk.r[k]; const di = tk.d[k]; return ri < t.n && F[ri].extra.scene_tick === 1 && F[ri].extra.scene_reply_frames === ri - di ? F[ri].extra.vel_requested : null; };
  const pubs: (number[] | null)[] = tk.d.map((_: number, k: number) => vis(k));
  const dist = (a: number[], b: number[]) => Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]);
  let dk2 = 0; const out: string[] = [];
  for (let k = 0; k < tk.d.length; k++) {
    if (tk.d[k] < 0) continue;
    const dbg = DBG[dk2++];
    if (k < 3 || tk.d[k] < 1) continue;
    const req = F[tk.d[k] - 1].extra.vel_requested;
    let lf: any = -1;
    const hist = [pubs[k-1], pubs[k-2], pubs[k-3]];
    if (hist.some((h) => h === null)) lf = '?';
    else if (dist(hist[0]!, req) <= 0.1) lf = 0; else if (dist(hist[1]!, req) <= 0.1) lf = 1; else if (dist(hist[2]!, req) <= 0.1) lf = 2;
    if (lf !== dbg?.lateFrames) out.push(`tick@${tk.d[k]} realLf ${lf} replayLf ${dbg?.lateFrames} req ${req[1].toFixed(3)} pubs ${hist.map((h) => h ? h[1].toFixed(3) : 'null').join(',')}`);
  }
  console.log(out.join('\n'));
}
