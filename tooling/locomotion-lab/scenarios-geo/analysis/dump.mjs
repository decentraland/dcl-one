// Compact frame dump: node dump.mjs <trace.jsonl> [t0] [t1] [step]
import { load, r2 } from './lib.mjs';
const [file, t0 = '0', t1 = '99', step = '1'] = process.argv.slice(2);
const tr = load(file);
console.log(JSON.stringify(tr.header.extra));
console.log('i     t      fwd jmp  x        y       z       hs(pos) mv(vel) vy(pos) vgy    gr jc glide  kind tick');
tr.frames.forEach((f, k) => {
  if (f.t < +t0 || f.t > +t1 || k % +step) return;
  const e = f.extra ?? {};
  console.log(
    [String(f.i).padEnd(5), r2(f.t, 3).padEnd(6), String(f.in.fwd).padEnd(3), f.in.jump ? 'J' : '.', r2(f.pos[0], 3).padStart(8), r2(f.pos[1], 3).padStart(7), r2(f.pos[2], 3).padStart(7),
      r2(f.hs, 2).padStart(6), r2(f.mv, 2).padStart(6), r2(f.vy, 2).padStart(7), r2(e.vel_gravity_y, 2).padStart(6), f.grounded ? 'G' : '-', e.jump_count, String(e.glide).padEnd(6), e.kind, e.physics_tick].join(' '),
  );
});
console.log(JSON.stringify(tr.footer));
