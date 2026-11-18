// yzm5: A/B rates of avatar-yaw reversal clusters, >30 deg jumps split monotonic/reversal, link to late+redispatch and long frames.
// usage: node flickstat.mjs <A play.jsonl> <B play.jsonl>
import fs from 'node:fs';
const wrap = d => ((d % 360) + 540) % 360 - 180;
const load = f => fs.readFileSync(f, 'utf8').split('\n').filter(l => l.startsWith('{"type":"frame"')).map(l => JSON.parse(l));
const res = [];
for (const file of process.argv.slice(2)) {
  const fr = load(file), T = fr.at(-1).t / 60;
  const d = fr.map((f, k) => k ? wrap(f.yaw_avatar - fr[k - 1].yaw_avatar) : 0);
  const isRev = k => k >= 2 && Math.abs(d[k - 1]) > 3 && Math.abs(d[k]) > 3 && Math.sign(d[k - 1]) !== Math.sign(d[k]);
  let revNoIn = 0, revNoInLR = 0, clusters = 0, last = -9, revNearLong = 0, revs = 0, j30mono = 0, j30rev = 0, lr = 0, lrFrames = 0, streak = 0, streaks = 0, strFr = 0;
  for (let k = 2; k < fr.length; k++) {
    const e = fr[k].extra, late = e.scene_reply_frames >= 1 && e.scene_redispatch === true;
    if (late) { lrFrames++; streak++; } else { if (streak >= 2) { streaks++; strFr += streak; } streak = 0; }
    const inCh = [k - 3, k - 2, k - 1, k].some(j => j > 0 && (fr[j].in.fwd !== fr[j - 1].in.fwd || fr[j].in.right !== fr[j - 1].in.right));
    const lrNear = [k - 2, k - 1, k].some(j => fr[j].extra.scene_reply_frames >= 1 && fr[j].extra.scene_redispatch === true);
    if (isRev(k) && !inCh) { revNoIn++; if (lrNear) revNoInLR++; }
    if (isRev(k)) { revs++; if (k - last > 2) clusters++; last = k; if (fr[k].dt > 0.033 || fr[k - 1].dt > 0.033) revNearLong++; }
    if (Math.abs(d[k]) > 30) { (isRev(k) || isRev(k + 1 < fr.length ? k + 1 : k)) ? j30rev++ : j30mono++; }
  }
  // speed zig-zag: horizontal displacement speed alternating >1.5 m/s up/down/up while input steady
  let zz = 0;
  for (let k = 2; k < fr.length; k++) {
    const s = j => Math.hypot(fr[j].vel[0], fr[j].vel[2]);
    const a = s(k - 1) - s(k - 2), b = s(k) - s(k - 1);
    if (Math.abs(a) > 1.5 && Math.abs(b) > 1.5 && Math.sign(a) !== Math.sign(b) && fr[k].extra.vel_external.every(v => v === 0)) zz++;
  }
  res.push({ name: file.split(/[\/]/).slice(-2, -1)[0], T, clusters, revs });
  console.log(`${res.at(-1).name}: ${T.toFixed(2)} min | reversal clusters ${clusters} (${(clusters / T).toFixed(1)}/min), reversals ${revs} (no input change ${revNoIn}, of them within 2 frames of late+redispatch ${revNoInLR}), near dt>33ms ${revNearLong} | >30deg jumps: monotonic ${j30mono}, in reversal ${j30rev} | late+redispatch frames ${lrFrames} (${(100 * lrFrames / fr.length).toFixed(1)}%), streaks>=2: ${streaks} (${strFr} frames) | speed zig-zag frames ${zz}`);
}
if (res.length === 2) {
  // conditional binomial test: given n = cA + cB clusters, cA ~ Bin(n, TA/(TA+TB))
  const [A, B] = res, n = A.clusters + B.clusters, p = A.T / (A.T + B.T);
  const lgam = x => { let s = 0; for (let i = 2; i < x + 1; i++) s += Math.log(i); return s; };
  const pmf = k => Math.exp(lgam(n) - lgam(k) - lgam(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p));
  const obs = pmf(A.clusters); let pv = 0; for (let k = 0; k <= n; k++) if (pmf(k) <= obs * (1 + 1e-9)) pv += pmf(k);
  console.log(`clusters ${A.name} ${A.clusters} vs ${B.name} ${B.clusters}: two-sided exact p = ${pv.toFixed(4)} (rate ratio ${((A.clusters / A.T) / (B.clusters / B.T)).toFixed(2)})`);
}
