// node ledge-wall/t-yx.mjs <file> [yoff]: y vs x along a walk (every frame between x0 and x1)
import fs from 'node:fs';
const [f, yo = 0, x0 = 131.2, x1 = 129.4] = process.argv.slice(2);
const fr = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
console.log(fr.filter((q) => q.pos[0] < +x0 && q.pos[0] > +x1).map((q) => `${q.pos[0].toFixed(2)}:${(q.pos[1] - yo).toFixed(3)}${q.grounded ? 'g' : ''}`).join(' '));
