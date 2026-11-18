import { move, cast } from '../stairs-slopes/geo.ts';
import { ledgeWorld } from './worlds.ts';
const w = ledgeWorld(1);
console.log(move(w, [129.9, 1.0], [0, -0.79], 0.02));
console.log(cast(w, 'capsule', [129.9, 1.0], [0, -1], 1));
console.log(cast(w, 'ball', [129.9, 1.0], [0, -1], 1, false, 0));
