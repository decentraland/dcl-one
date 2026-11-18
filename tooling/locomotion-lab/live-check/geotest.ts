import { move, slopeWorld } from './geo.ts';
const w = slopeWorld(80);
let p: [number, number] = [147.0, 0];
for (let i = 0; i < 6; i++) { p = move(w, p, [10, 0], 0.02) as [number, number]; console.log(i, p[0].toFixed(4), p[1].toFixed(4)); }
p = [147.0, 0];
for (let i = 0; i < 6; i++) { p = move(w, p, [10, -0.6], 0.02) as [number, number]; console.log('g', i, p[0].toFixed(4), p[1].toFixed(4)); }
