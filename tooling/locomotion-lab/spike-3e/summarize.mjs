// Prints markdown tables from results/*.json.
import fs from "node:fs";
const f = (x, d = 3) => (x == null ? "-" : (+x).toFixed(d));
const us = (ms) => (ms == null ? "-" : (ms * 1000).toFixed(0));
const load = (n) => JSON.parse(fs.readFileSync(`results/${n}.json`, "utf8"));
const LABEL = { js: "a0 plain JS (same thread)", as: "a AssemblyScript wasm (same thread)", porf: "a Porffor wasm (same thread)", qjs: "a QuickJS-wasm (same thread)", "sab-wait": "b worker SAB+Atomics.wait", "sab-spin": "b worker SAB spin", postmessage: "c worker postMessage" };

for (const name of process.argv.slice(2)) {
  const r = load(name);
  console.log(`\n### ${name}  (cores ${r.cores}, crossOriginIsolated ${r.crossOriginIsolated}, page rAF ${f(r.rafFps, 0)} fps)\n`);
  const first = r.results.find((x) => x.ok)?.result;
  if (first?.micro) {
    console.log("| path | load | per call p50 us | p90 | p99 | max | n |\n|---|---|---|---|---|---|---|");
    for (const x of r.results) {
      if (!x.ok) { console.log(`| ${x.cfg.path} | ERR ${x.error.slice(0, 80)} |`); continue; }
      const v = x.result, s = v.perCallUs;
      console.log(`| ${LABEL[v.path]} | ${v.load} | ${f(s.p50, 2)} | ${f(s.p90, 2)} | ${f(s.p99, 2)} | ${f(s.max, 2)} | ${s.n}${v.path in { js: 1, as: 1, porf: 1, qjs: 1 } ? "x1000" : ""} |`);
    }
  } else {
    console.log("| path | fps | ticks | p50 us | p90 us | p99 us | p99.9 us | max us | >100us | >500us | >1ms | misses (2ms budget / frame deadline) | frame p99 ms | checksum |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const x of r.results) {
      if (!x.ok) { console.log(`| ${x.cfg.path} | ERR ${x.error.slice(0, 80)} |`); continue; }
      const v = x.result, s = v.latencyMs;
      console.log(`| ${LABEL[v.path]} | ${f(v.fps, 0)} | ${v.ticks} | ${us(s.p50)} | ${us(s.p90)} | ${us(s.p99)} | ${us(s.p999)} | ${us(s.max)} | ${v.over["0.1"]} | ${v.over["0.5"]} | ${v.over["1"]} | ${v.misses} | ${f(v.frameMs.p99, 2)} | ${v.checksum} |`);
    }
  }
}
