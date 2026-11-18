// Event extraction from a Unity geo trace (vertical + stun), shared by ledge / hard-landing analysis.
// Events: leave (grounded -> airborne without a jump launch), press (in.jump rising edge), jc (jump_count change),
// launch (vel_gravity_y turns > 0.5 from <= 0: ground/coyote jump or air-jump launch), hover (air-jump hold, vgy == 0
// while airborne), land (airborne -> grounded) with top y since the last grounded frame / last rise->fall turn,
// zeroed (grounded, movement key held, MoveVelocity 0: the stun) spans.
export function events(tr) {
  const fr = tr.frames;
  const ev = [];
  let lastG = null; // last grounded frame
  let top = null; // highest y since last grounded (Unity TopUngroundedHeight approximates: grounded y or the turn)
  let hoverStart = null;
  for (let i = 1; i < fr.length; i++) {
    const f = fr[i], p = fr[i - 1];
    const e = f.extra ?? {}, pe = p.extra ?? {};
    if (f.in.jump && !p.in.jump) ev.push({ e: 'press', t: f.t, i, y: f.pos[1], jc: e.jump_count, g: f.grounded });
    if (e.jump_count !== pe.jump_count) ev.push({ e: 'jc', t: f.t, i, from: pe.jump_count, to: e.jump_count, y: f.pos[1], g: f.grounded });
    if (p.grounded && !f.grounded) {
      ev.push({ e: e.vel_gravity_y > 0.5 ? 'takeoff-jump' : 'leave', t: f.t, i, x: f.pos[0], z: f.pos[2], y: p.pos[1], hs: p.hs, hsAir: f.hs, vgy: e.vel_gravity_y });
    }
    if (!f.grounded && e.vel_gravity_y === 0 && hoverStart == null) hoverStart = f;
    if (hoverStart && (e.vel_gravity_y !== 0 || f.grounded)) {
      ev.push({ e: 'hover', t: hoverStart.t, i, dur: f.t - hoverStart.t, ticks: (e.physics_tick ?? 0) - (hoverStart.extra?.physics_tick ?? 0), y: hoverStart.pos[1] });
      hoverStart = null;
    }
    if (e.vel_gravity_y > 0.5 && !(pe.vel_gravity_y > 0.5)) ev.push({ e: 'launch', t: f.t, i, y: p.pos[1], vgy: e.vel_gravity_y, hs: f.hs, mv: f.mv });
    if (!f.grounded) top = Math.max(top ?? -1e9, f.pos[1]);
    if (!p.grounded && f.grounded) {
      ev.push({ e: 'land', t: f.t, i, y: f.pos[1], top, drop: top - f.pos[1], vgyLast: pe.vel_gravity_y, vyPos: p.vy, hsLand: p.hs, mvLand: p.mv, x: f.pos[0] });
    }
    if (f.grounded) top = Math.max(f.pos[1], -1e9), lastG = f;
    if (f.grounded) top = f.pos[1];
  }
  // stun spans: grounded frames right after a landing with mv 0 although a movement key is held, until mv > 0
  const lands = ev.filter((x) => x.e === 'land');
  for (const l of lands) {
    let j = l.i + 1;
    let firstHeldZero = null, end = null;
    for (; j < fr.length; j++) {
      const f = fr[j];
      if (!f.grounded) break;
      if (f.mv > 0.01) { end = f; break; }
      if ((f.in.fwd || f.in.right) && firstHeldZero == null) firstHeldZero = f;
    }
    l.zeroUntil = end ? end.t : null; // first frame with motion after the landing (any input)
    l.zeroHeld = firstHeldZero ? firstHeldZero.t : null; // first zero frame with a key held
    l.stopT = end ? end.t - l.t : null;
    l.firstMoveHs = end ? end.mv : null;
    l.ticksToMove = end ? (end.extra?.physics_tick ?? 0) - (fr[l.i].extra?.physics_tick ?? 0) : null;
  }
  return ev;
}

export const fmtEv = (ev) => ev.map((x) => {
  const r = (v, d = 2) => (v == null ? '-' : Number(v).toFixed(d));
  switch (x.e) {
    case 'press': return `press@${r(x.t)}${x.g ? 'G' : 'A'}/jc${x.jc}`;
    case 'jc': return `jc${x.from}->${x.to}@${r(x.t)}`;
    case 'leave': return `leave@${r(x.t)} x${r(x.x)} hs${r(x.hs)}->${r(x.hsAir)}`;
    case 'takeoff-jump': return `takeoff@${r(x.t)} y${r(x.y)}`;
    case 'hover': return `hover@${r(x.t)} ${x.ticks}tk`;
    case 'launch': return `launch@${r(x.t)} y${r(x.y)} vgy${r(x.vgy)} hs${r(x.hs)}`;
    case 'land': return `land@${r(x.t)} top${r(x.top)} drop${r(x.drop)} vgy${r(x.vgyLast)} hs${r(x.hsLand)} move@${r(x.zeroUntil)}(${x.ticksToMove}tk)`;
    default: return x.e;
  }
}).join(' | ');
