// Frame-rate / dropped-frame QA over all geo-unity traces (except slopes).
import { TR, walk, load, fpsInfo, lowFps, r2, writeOut } from './lib.mjs';

const suites = ['hard-landing', 'wall', 'stairs', 'ledge'];
let out = '';
for (const s of suites) {
  const files = walk(`${TR}/${s}`);
  let low = [];
  let sum = { n: 0, fps: [], drop: 0, mism: 0 };
  for (const f of files) {
    const t = load(f);
    const i = fpsInfo(t);
    sum.n++;
    sum.fps.push(i.fps);
    sum.drop += i.dropped;
    sum.mism += i.mism ?? 0;
    const fm = t.frames.reduce((a, b) => (b.dt > a.dt ? b : a)); if (lowFps(i) || i.mism || i.dropped) low.push(`  ${f.slice(TR.length + 1)} hitch@t=${r2(fm.t)}  fps ${r2(i.fps, 1)} maxDt ${r2(i.maxDt * 1000, 0)}ms dropped ${i.dropped}/${i.n} (footer ${i.footerDropped}) >50ms ${i.big} mism ${i.mism}`);
  }
  out += `== ${s}: ${sum.n} traces, fps min ${r2(Math.min(...sum.fps), 1)} max ${r2(Math.max(...sum.fps), 1)}, dropped total ${sum.drop}, input mismatch total ${sum.mism}, flagged ${low.length}\n${low.join('\n')}\n`;
}
writeOut('qa.txt', out);
console.log(out);
