// Coyote vs air jump after a walk-off, in 50 Hz ticks from the leave (first ungrounded frame's physics_tick).
// pressTick = physics_tick of the frame whose in.jump turns true (Unity arms TickWhenJumpOccurred = tick + 1);
// jc1Tick = tick where jump_count turns 0 -> 1 without a press (coyote window end); outcome from the trace:
// coyote = a ground-height launch (vgy 8.54) with no hover; air = 10-tick hover then 11.85 launch.
import { TR, walk, load, r2, writeOut } from './lib.mjs';
import { events } from './events.mjs';
let out = 'run                              leave t  leaveTk  press t  press-leave s  press tk-leave tk  jc0->1 tk-leave tk  jc at press  outcome   launch y-top   top-ground m  land t\n';
const files = walk(`${TR}/ledge`).filter((f) => /coyote|airjump|dj-ledge|walkoff/.test(f));
const summary = {};
for (const f of files) {
  const t = load(f);
  const fr = t.frames;
  const ev = events(t);
  const lv = ev.find((e) => e.e === 'leave');
  if (!lv) continue;
  const leaveTk = fr[lv.i].extra.physics_tick;
  const jc1 = ev.find((e) => e.e === 'jc' && e.from === 0 && e.to === 1 && !ev.some((p) => p.e === 'press' && p.t <= e.t));
  const presses = ev.filter((e) => e.e === 'press');
  const topH = (+(t.id.match(/-h([\d.]+)-/) ?? [0, 4.7])[1]);
  const land = ev.find((e) => e.e === 'land' && e.y < 0.2);
  if (!presses.length) {
    out += `${(t.id.replace('ledge-', '') + ' r' + t.rep).padEnd(33)}${r2(lv.t).padStart(7)} ${String(leaveTk).padStart(8)}  -        -              -                  ${jc1 ? jc1.i && fr[jc1.i].extra.physics_tick - leaveTk : '-'}\n`;
    continue;
  }
  presses.forEach((p, k) => {
    const pTk = fr[p.i].extra.physics_tick;
    const nextLaunch = ev.find((e) => e.e === 'launch' && e.t >= p.t - 0.001);
    const hov = ev.find((e) => e.e === 'hover' && e.t >= p.t - 0.001 && e.t < p.t + 0.1);
    let outcome = hov ? 'air' : nextLaunch && nextLaunch.t - p.t < 0.06 ? (Math.abs(nextLaunch.vgy - 8.54) < 0.2 ? 'coyote' : 'launch?') : 'none';
    if (p.g) outcome = 'ground';
    const l = hov ? ev.find((e) => e.e === 'launch' && e.t > hov.t) : nextLaunch;
    const key = t.id.replace(/__.*/, '');
    (summary[key] ??= []).push(outcome);
    out += `${(t.id.replace('ledge-', '') + ' r' + t.rep + (k ? ' #2' : '')).padEnd(33)}${r2(lv.t).padStart(7)} ${String(leaveTk).padStart(8)} ${r2(p.t).padStart(7)} ${r2(p.t - lv.t, 3).padStart(10)} ${String(pTk - leaveTk).padStart(14)} ${String(jc1 ? fr[jc1.i].extra.physics_tick - leaveTk : '-').padStart(18)} ${String(p.jc).padStart(12)}  ${outcome.padEnd(8)} ${r2(l ? l.y - 0.08 - topH : null).padStart(10)} ${r2(land ? land.top - 0.08 : null).padStart(14)} ${r2(land?.t).padStart(7)}\n`;
  });
}
writeOut('coyote.txt', out);
console.log(out);
