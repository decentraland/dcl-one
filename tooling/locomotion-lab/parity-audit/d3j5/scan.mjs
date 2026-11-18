// d3j5: scan free-play Bevy traces (format 1/2 with extra.locomotion) for air-lens parity cases.
// Usage: node scan.mjs <trace.jsonl>...
// 1) stun reference: Bevy = highest point since ground (vertical.ts topY); Unity = latest apex
//    (StunCharacterSystem: TopUngroundedHeight on GravityVelocity.y >=0 -> <0, reset while Gliding, = y while grounded).
// 2) jump presses while sliding (steep slope): what the model did.
// 3) air jumps launched with diagonal keys (Unity keyboard composite mode=1 -> Axes (1,1) -> impulse x1.414).
// 4) glide landings with the jump key still held after touchdown (Unity ApplySlopeModifier off while held).
import fs from 'node:fs';

const DROP = 8;
const out = { stun: [], slidePress: [], diagAir: [], airJumps: 0, glideLandHeld: [], landings: 0, glideLandings: 0 };

for (const file of process.argv.slice(2)) {
  const fr = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.type === 'frame');
  const name = file.replace(/.*out\//, '').replace(/\/play\.jsonl$/, '');
  const loco = f => f.extra?.locomotion ?? {};
  let air = null; // current airtime
  let prevJump = false, prevVy = 0, prevCount = 0;
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i], lc = loco(f);
    const g = lc.grounded ?? f.grounded;
    const y = f.pos[1], vy = f.vel ? f.vel[1] : 0;
    const jump = !!f.in.jump;
    const press = jump && !prevJump;
    if (!g) {
      if (!air) air = { t0: f.t, startY: fr[Math.max(0, i - 1)].pos[1], maxY: -Infinity, apexTop: fr[Math.max(0, i - 1)].pos[1], glided: false, airJump: false };
      air.maxY = Math.max(air.maxY, y);
      if (lc.glide === 'gliding') { air.apexTop = y; air.glided = true; air.maxYGlide = y; }
      if (prevVy >= 0 && vy < 0) air.apexTop = y;
      if (lc.jump_count === 2 && prevCount < 2) air.airJump = true;
    } else if (air) {
      // landing
      out.landings++;
      const bevyTop = air.glided ? Math.max(air.maxYGlide, maxAfterGlide(fr, air, i)) : air.maxY;
      const bevyDrop = bevyTop - y, unityDrop = air.apexTop - y;
      let stunned = false;
      for (let k = i; k < Math.min(fr.length, i + 6); k++) if (loco(fr[k]).stunned) stunned = true;
      if ((bevyDrop > DROP) !== (unityDrop > DROP) || stunned !== (bevyDrop > DROP))
        out.stun.push({ file: name, tLand: +f.t.toFixed(2), t0: +air.t0.toFixed(2), maxY: +air.maxY.toFixed(2), lastApex: +air.apexTop.toFixed(2), landY: +y.toFixed(2), bevyRule: bevyDrop > DROP, unityRule: unityDrop > DROP, stunnedInTrace: stunned, airJump: air.airJump, glided: air.glided });
      if (air.glided) {
        out.glideLandings++;
        let held = 0, moving = 0;
        for (let k = i; k < fr.length && fr[k].in.jump; k++) { held = fr[k].t - f.t; if (Math.hypot(fr[k].vel?.[0] ?? 0, fr[k].vel?.[2] ?? 0) > 1) moving = held; }
        if (held > 0.05) out.glideLandHeld.push({ file: name, t: +f.t.toFixed(2), heldAfter: +held.toFixed(2), movingWhileHeld: +moving.toFixed(2) });
      }
      air = null;
    }
    if (press && lc.sliding) {
      // what happens within 0.5 s
      let maxVy = -Infinity, cnt0 = lc.jump_count, cnt1 = cnt0;
      for (let k = i; k < fr.length && fr[k].t - f.t < 0.5; k++) { maxVy = Math.max(maxVy, fr[k].vel?.[1] ?? 0); cnt1 = Math.max(cnt1, loco(fr[k]).jump_count ?? 0); }
      out.slidePress.push({ file: name, t: +f.t.toFixed(2), jumpCountBefore: cnt0, jumpCountAfter: cnt1, maxVyNext05: +maxVy.toFixed(2) });
    }
    if (lc.jump_count === 2 && prevCount === 1 && !(lc.grounded ?? f.grounded)) {
      out.airJumps++;
      // launch ~0.2 s after the press: keys at launch
      let k = i; while (k < fr.length - 1 && fr[k].t - f.t < 0.2) k++;
      const inp = fr[k].in;
      if (Math.abs(inp.fwd) > 0.1 && Math.abs(inp.right) > 0.1) {
        out.diagAir.push({ file: name, t: +f.t.toFixed(2), sprint: inp.sprint, walk: inp.walk, hspeedAfter: +Math.hypot(fr[Math.min(fr.length - 1, k + 2)].vel?.[0] ?? 0, fr[Math.min(fr.length - 1, k + 2)].vel?.[2] ?? 0).toFixed(2) });
      }
    }
    prevJump = jump; prevVy = vy; prevCount = lc.jump_count ?? 0;
  }
}

// Bevy keeps max(topY, y) after the glide: the max of heights since the glide's last gliding frame
function maxAfterGlide(fr, air, iLand) {
  let m = -Infinity, seen = false;
  for (let k = iLand - 1; k >= 0; k--) {
    const lc = fr[k].extra?.locomotion ?? {};
    if (lc.glide === 'gliding') { seen = true; m = Math.max(m, fr[k].pos[1]); break; }
    m = Math.max(m, fr[k].pos[1]);
  }
  return seen ? m : -Infinity;
}

const summary = {
  landings: out.landings,
  stunRuleDisagree: out.stun.filter(s => s.bevyRule !== s.unityRule).length,
  traceVsBevyRule: out.stun.filter(s => s.stunnedInTrace !== s.bevyRule).length,
  airJumps: out.airJumps, diagAirJumps: out.diagAir.length,
  slidePresses: out.slidePress.length,
  slidePressAirJumped: out.slidePress.filter(s => s.jumpCountAfter > s.jumpCountBefore && s.maxVyNext05 > 1).length,
  glideLandings: out.glideLandings, glideLandHeld: out.glideLandHeld.length,
};
console.log(JSON.stringify(summary, null, 1));
fs.writeFileSync(new URL('./scan-out.json', import.meta.url), JSON.stringify({ summary, ...out }, null, 1));
