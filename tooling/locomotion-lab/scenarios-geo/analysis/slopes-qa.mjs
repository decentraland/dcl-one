// Frame-rate / dropped-frame QA over the slopes traces: node slopes-qa.mjs
import { TR, walk, load, fpsInfo, lowFps, r2, writeOut } from './lib.mjs';
const files = walk(`${TR}/slopes`);
let low = [], fps = [], drop = 0, mism = 0, n = 0;
for (const f of files) {
  const t = load(f), i = fpsInfo(t);
  n++; fps.push(i.fps); drop += i.dropped; mism += i.mism ?? 0;
  const fm = t.frames.reduce((a, b) => (b.dt > a.dt ? b : a));
  if (lowFps(i) || i.mism || i.dropped) low.push(`  ${f.slice(TR.length + 8)} hitch@t=${r2(fm.t)} fps ${r2(i.fps, 1)} maxDt ${r2(i.maxDt * 1000, 0)}ms dropped ${i.dropped}/${i.n} (footer ${i.footerDropped}) >50ms ${i.big} mism ${i.mism}${lowFps(i) ? ' LOW' : ''}`);
}
const s = [...fps].sort((a, b) => a - b);
const out = `== slopes: ${n} traces, fps min ${r2(s[0], 1)} median ${r2(s[s.length >> 1], 1)} max ${r2(s.at(-1), 1)}, dropped total ${drop}, input mismatch total ${mism}, flagged ${low.length}\n${low.join('\n')}\n`;
writeOut('slopes-qa.txt', out);
console.log(out);
