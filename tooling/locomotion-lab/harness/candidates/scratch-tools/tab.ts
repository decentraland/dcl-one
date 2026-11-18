import * as fs from 'node:fs';
const dir = 'harness/candidates/scratch-tools/';
const cols: [string, string, string][] = [
  ['HEAD', 'head.json', 'bevy'], ['u50/1', 'u50.json', 'unity50'],
  ['a', 'a.json', 'bevy'], ['b', 'b.json', 'bevy'], ['c', 'c.json', 'bevy'], ['d', 'd.json', 'bevy'], ['c-ideal', 'c.json', 'ideal'],
];
const data = cols.map(([n, f, m]) => [n, JSON.parse(fs.readFileSync(dir + f, 'utf8')).scores[m]] as const);
const short: any = { 'jog-W-hold2.0-release': 'jog', 'run-W1.5-reverse-S1.5-release': 'rev', 'walk-D-tap0.1': 'tap' };
console.log('scen metric fps   unity | ' + data.map(([n]) => n.padStart(14)).join(' '));
const rows0 = data[0][1].rows;
for (let i = 0; i < rows0.length; i++) {
  const r = rows0[i];
  console.log(`${short[r.scenario].padEnd(4)} ${r.metric.padEnd(6)} ${String(r.fps).padStart(3)} ${r.unity.toFixed(3).padStart(7)} | ` +
    data.map(([, s]) => `${s.rows[i].cand.toFixed(3).padStart(7)} (${s.rows[i].nerr.toFixed(2)})`).join(' '));
}
console.log('SCORE ' + data.map(([n, s]) => `${n} ${s.score.toFixed(1)}`).join(', '));
for (const v of ['pm0', 'pm2', 'pick0', 'lead2']) {
  const s = JSON.parse(fs.readFileSync(dir + `a-${v}.json`, 'utf8')).scores.bevy;
  console.log(`variant a+${v}: ${s.score.toFixed(1)}`);
}
// per fps
for (const [n, s] of data) {
  const by: Record<number, number[]> = {};
  for (const r of s.rows) (by[r.fps] ??= []).push(r.nerr);
  console.log(`${n.padEnd(8)} per fps: ` + Object.entries(by).map(([f, e]) => `${f}: ${(100 * e.reduce((a, b) => a + b, 0) / e.length).toFixed(1)}`).join('  '));
}
