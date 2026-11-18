// Merges field-kit v2 JSON results into markdown tables. Older formats are listed and skipped.
// Usage (from field-kit/): node aggregate.mjs results > results/summary.md
// Reads only the given directory (not subdirectories: results/selftest and results/old-format stay out).
import fs from "node:fs";
import path from "node:path";
import { PATHS, SHORT, summarize, summaryCells, SUMMARY_HEAD } from "./web/summary.js";

const dir = process.argv[2];
if (!dir) { console.error("usage: node aggregate.mjs <dir-of-json>"); process.exit(1); }
const reports = [], skipped = [];
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (r.kit !== "movement-cell-field-kit") continue;
    if (r.format !== 2) { skipped.push(f); continue; }
    reports.push({ file: f, ...r });
  } catch (e) { console.error(`skip ${f}: ${e.message}`); }
}
if (!reports.length) { console.error(`no field kit v2 results in ${dir}${skipped.length ? ` (old format skipped: ${skipped.join(", ")})` : ""}`); process.exit(1); }

const cell = (s) => String(s ?? "—").replace(/\|/g, "\\|").replace(/\n/g, " ");
const md = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
const name = (r, i) => `D${i + 1} ${r.deviceName || (r.device.uaData && (r.device.uaData.model || r.device.uaData.platform)) || "device"}`;
const browser = (d) => (d.uaData && d.uaData.browsers ? d.uaData.browsers.join(", ")
  : (d.userAgent.match(/(Firefox|Edg|OPR|Chrome|Version)\/[\d.]+( Mobile)?( Safari)?/) || [d.userAgent])[0]);
const cfgOf = (e) => (e.ok ? e.result : e.cfg);
const failed = (x) => (x.timeout ? "NOT STOPPED (timeout)" : `failed: ${String(x.error).split("\n")[0].slice(0, 60)}`);
const f3 = (s, a, b, c) => (s ? `${s[a]} / ${s[b]} / ${s[c]}` : "—");

const out = [];
out.push(`# Movement cell field kit v2 (final candidates): ${reports.length} run(s)\n`);
const builds = [...new Set(reports.map((r) => r.build && r.build.text))];
out.push(`Builds: ${builds.join("; ")}\n`);
out.push("Paths: AS+fuel = AssemblyScript cell (converted from the creator's TS) + injected fuel + 16 MiB cap (main); QuickJS+fuel = QuickJS-ng wasm + injected fuel + 32 MiB cap (fallback); postMessage = plain JS cell in a worker, async (today); AS raw = AS cell without limits (reference).\n");
out.push("**miss** = no accepted result (fuel, trap, refused output, no reply) or finished after the frame's useful deadline (frame start + period − engine work). **frame share** = cell time in a frame / frame period.\n");
if (skipped.length) out.push(`Skipped (old format): ${skipped.join(", ")}\n`);
out.push("## Devices\n");
out.push(md(["id", "browser", "platform", "threads", "mem GB", "GPU", "screen Hz", "https / isolated", "timer µs", "battery", "load", "quick", "warnings"],
  reports.map((r, i) => {
    const d = r.device;
    return [name(r, i), browser(d), d.uaData ? `${d.uaData.platform} ${d.uaData.platformVersion || ""}${d.uaData.model ? " " + d.uaData.model : ""}` : "",
      d.cores, d.deviceMemoryGB, d.gpu && d.gpu.renderer, d.screen.refreshHz, `${d.secureContext ? "yes" : "no"} / ${d.crossOriginIsolated ? "yes" : "no"}`, d.timerResolutionUs,
      d.battery ? `${d.battery.level}%${d.battery.charging ? " chg" : " BAT"}` : "", r.settings.loadWorkers, r.settings.quick ? "yes" : "", (r.warnings || []).length];
  })));
out.push("\n## Summary\n");
out.push(md(["device", ...SUMMARY_HEAD], reports.flatMap((r, i) => summarize(r).map((s) => [name(r, i), ...summaryCells(s)]))));
for (const mode of ["raf", "spin60", "spin144"]) {
  const rows = [];
  reports.forEach((r, i) => {
    for (const p of PATHS) {
      const x = r.paced.find((e) => cfgOf(e).path === p && cfgOf(e).mode === mode);
      if (!x) continue;
      if (!x.ok) { rows.push([name(r, i), SHORT[p], failed(x)]); continue; }
      const y = x.result, b = y.tickBatch && y.tickBatch.perCallUs;
      rows.push([name(r, i), SHORT[p], y.fps, f3(y.latencyUs, "p50", "p99", "max"), b ? `${b.p50} / ${b.p99}` : "—", y.misses, `${y.late} / ${JSON.stringify(y.failed)}`,
        f3(y.sharePct, "p50", "p99", "max"), `${y.dev.cont} / ${y.dev.discrete}`, `${y.jumps} (${y.jumpViolations} double)`, y.ticks]);
    }
  });
  if (!rows.length) continue;
  out.push(`\n## Paced, ${mode}\n`);
  out.push(md(["device", "path", "fps", "call µs p50/p99/max", "batch p50/p99", "miss", "late / failed", "frame share % p50/p99/max", "dev / discrete", "jumps", "ticks"], rows));
}
out.push("\n## Hitch: stall → catch-up frame (ticks, cell ms = share of the frame, misses, jumps from one press)\n");
{
  const rows = [];
  reports.forEach((r, i) => {
    for (const x of r.hitch) {
      const c = cfgOf(x);
      if (!x.ok) { rows.push([name(r, i), SHORT[c.path], c.mode, failed(x)]); continue; }
      const y = x.result;
      const h = (y.hitches || []).map((s) => `${s.ticks} ticks, ${s.cellMs} ms = ${s.sharePct}%, miss ${s.misses}, jumps ${s.jumps}`);
      while (h.length < 3) h.push("—");
      rows.push([name(r, i), SHORT[y.path], y.mode, ...h, y.jumpViolations]);
    }
  });
  out.push(md(["device", "path", "frames", ...reports[0].settings.hitches.map((s) => `${s.ms} ms stall`), "double jumps"], rows));
}
out.push("\n## Hot loop µs p50 / p99, fuel per step p50 / max, startup ms\n");
{
  const rows = [];
  reports.forEach((r, i) => {
    for (const x of r.micro) {
      if (!x.ok) { rows.push([name(r, i), SHORT[x.cfg.path], failed(x)]); continue; }
      const y = x.result, f = y.fuelPerStep, s = y.startup || {};
      rows.push([name(r, i), SHORT[y.path], `${y.perCallUs.p50} / ${y.perCallUs.p99}`, f ? `${f.p50} / ${f.max} (budget ${f.budget})` : "—", s.totalMs,
        Object.entries(s).filter(([k]) => k !== "totalMs").map(([k, v]) => `${k} ${v}`).join(", ")]);
    }
  });
  out.push(md(["device", "path", "µs p50 / p99", "fuel/step", "startup ms", "startup detail"], rows));
}
out.push("\n## Limits\n");
{
  const rows = [];
  reports.forEach((r, i) => {
    for (const x of r.limits) {
      if (!x.ok) { rows.push([name(r, i), SHORT[x.cfg.path], failed(x)]); continue; }
      const y = x.result, h = y.hang, a = y.alloc, c = y.memCap;
      rows.push([name(r, i), SHORT[y.path], `${y.fuel / 1e6}M fuel, ${y.capMiB} MiB`,
        `${h.stopped}/${y.reps}: ${h.abortMs.p50} / ${h.abortMs.max}`, `${h.recoverMs.p50} / ${h.recoverMs.max} (${h.recovered}/${y.reps} ok)`,
        `${a.stopped}/${y.reps}: ${a.abortMs.p50} / ${a.abortMs.max} (${a.how})`, `${c.held && c.stopped ? "held" : "NOT HELD"}: ${c.how}, ${c.ms} ms, ${c.peakMiB} MiB`,
        y.stateReset.pass ? `pass (${y.stateReset.recoverMs} ms)` : "FAIL", y.badOutput.refused && y.badOutput.stateKept ? "refused" : "ACCEPTED", y.nsPerFuel]);
    }
  });
  out.push(md(["device", "path", "limit", "hang: stopped, abort ms p50/max", "recovery ms p50/max", "alloc bomb abort ms", "memory cap", "reset after trap", "bad output", "ns/fuel"], rows));
}
const warn = reports.flatMap((r, i) => (r.warnings || []).map((w) => `- ${name(r, i)}: ${w}`));
if (warn.length) out.push(`\n## Warnings\n\n${warn.join("\n")}`);
out.push(`\nSources: ${reports.map((r) => r.file).join(", ")}`);
console.log(out.join("\n"));
