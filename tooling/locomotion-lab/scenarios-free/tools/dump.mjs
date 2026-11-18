// node dump.mjs <id> [step=6] [from] [to]: trace vs sim (orig, conv) frames of one case from sim-out/<id>.sim.json
import fs from 'node:fs';
const [id, step = 6, from = -1, to = 1e9] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(new URL(`../sim-out/${id}.sim.json`, import.meta.url)));
const tr = s.frames.trace, o = s.frames.orig.filter((x) => !x.lead), c = s.frames.conv.filter((x) => !x.lead);
const P = (x) => x.pos.map((v) => v.toFixed(2).padStart(7)).join(',') + (x.grounded ? ' g' : ' -');
for (let i = 0; i < o.length; i += +step) {
  if (o[i].t < +from || o[i].t > +to) continue;
  console.log(o[i].t.toFixed(2).padStart(6), '| trace', P(tr[i]), '| orig', P(o[i]), 'v', o[i].vel.map((v) => v.toFixed(1)).join(','), '| conv', P(c[i]));
}
