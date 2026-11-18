// node sum.mjs out/<tag>...  -> press->first motion ms per session: n, median, p90, mean, frame med, panel missRate/redispatch
import fs from 'node:fs';
for (const d of process.argv.slice(2)) {
  const r = JSON.parse(fs.readFileSync(`${d}/probe.json`, 'utf8')).out.runs;
  const a = r.map((x) => x.firstMoveAfterDownMs).filter((x) => x != null).sort((p, q) => p - q);
  let rep = {}; try { rep = JSON.parse(JSON.parse(fs.readFileSync(`${d}/replies.txt`, 'utf8')).out); } catch {}
  const f = r.map((x) => x.frameMedMs).sort((p, q) => p - q);
  console.log(d.padEnd(10), 'n', a.length, 'median', a[a.length >> 1], 'p90', a[Math.floor(a.length * 0.9)], 'mean', (a.reduce((s, x) => s + x, 0) / a.length).toFixed(1), 'frame', f[f.length >> 1], 'miss%', rep.missRate, 'redisp', JSON.stringify(rep.redispatch), '| all', a.join(' '));
}
