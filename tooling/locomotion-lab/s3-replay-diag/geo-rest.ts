import { move } from '../stairs-slopes/geo.ts';
import { flatWorld } from '../ledge-wall/worlds.ts';
const w = flatWorld();
for (const [y, vy] of [[0.1, -5], [0.0154, -6.06], [0.03, -1.03]]) { const p = move(w, [8, y], [7.7, vy], 0.0161); console.log(y, vy, '->', p[1]); }
