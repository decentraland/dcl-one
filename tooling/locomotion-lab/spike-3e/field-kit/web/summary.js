// One summary row per path, shared by the page (app.js) and aggregate.mjs.
export const PATHS = ["as-fuel", "qjs", "postmessage", "as"];
export const LABEL = {
  "as-fuel": "AS cell + fuel + memory cap (main)",
  qjs: "QuickJS-ng wasm + fuel + memory cap (fallback)",
  postmessage: "postMessage to a worker (today, async)",
  as: "AS cell, no limits (reference)",
};
export const SHORT = { "as-fuel": "AS+fuel", qjs: "QuickJS+fuel", postmessage: "postMessage", as: "AS raw" };

const ok = (list, p) => list.filter((e) => e.ok && e.result.path === p).map((e) => e.result);

export function summarize(report) {
  return PATHS.map((p) => {
    const paced = ok(report.paced, p), hitch = ok(report.hitch, p);
    const raf = paced.find((x) => x.mode === "raf") || paced[0];
    const micro = ok(report.micro, p)[0];
    const lim = ok(report.limits, p)[0];
    const failed = [...report.paced, ...report.hitch, ...report.micro, ...report.limits].filter((e) => !e.ok && e.cfg.path === p).length;
    if (!paced.length && !micro) return { path: p, failed };
    const sum = (xs, k) => xs.reduce((s, x) => s + x[k], 0);
    const max = (xs, f) => (xs.length ? Math.max(...xs.map(f)) : null);
    const h12 = {};
    for (const x of hitch) { const h = (x.hitches || []).find((s) => s.stallMs === 250); if (h) h12[x.mode] = h; }
    return {
      path: p, failed,
      callUs: raf && { p50: raf.latencyUs.p50, p99: raf.latencyUs.p99, mode: raf.mode, batch: raf.tickBatch && raf.tickBatch.perCallUs },
      hotUs: micro && micro.perCallUs.p50,
      misses: sum(paced, "misses"), ticks: sum(paced, "ticks"),
      hitchMisses: sum(hitch, "misses"),
      shareP50: raf && raf.sharePct.p50, shareMax: max(paced, (x) => x.sharePct.max),
      hitch12: h12,
      jumpViolations: sum(paced, "jumpViolations") + sum(hitch, "jumpViolations"),
      dev: max(paced, (x) => x.dev.cont), devDiscrete: paced.reduce((s, x) => s + x.dev.discrete, 0),
      abort: lim && lim.hang.abortMs, recover: lim && lim.hang.recoverMs, alloc: lim && lim.alloc.abortMs,
      cap: lim && lim.memCap, stateReset: lim && lim.stateReset.pass, badOutput: lim && lim.badOutput.refused && lim.badOutput.stateKept,
      startupMs: micro && micro.startup && micro.startup.totalMs,
    };
  });
}

// text cells for one summary row (page and markdown)
export function summaryCells(s) {
  const f = (v, d = 1) => (v == null ? "—" : Number(v).toFixed(d));
  if (!s.callUs && s.hotUs == null) return [SHORT[s.path], `failed (${s.failed})`, "", "", "", "", "", "", ""];
  const h = ["spin144", "spin60"].filter((m) => s.hitch12[m]).map((m) => `${f(s.hitch12[m].sharePct)}% (${s.hitch12[m].ticks} ticks) @${m.slice(4)} Hz`).join(", ") || "—";
  const b = s.callUs && s.callUs.batch;
  return [
    SHORT[s.path],
    s.callUs ? `${f(s.callUs.p50, 0)} / ${f(s.callUs.p99, 0)}${b ? ` (batch ${f(b.p50)})` : ""}` : "—",
    f(s.hotUs, 2),
    `${s.misses} / ${s.ticks}${s.hitchMisses ? ` (+${s.hitchMisses} hitch)` : ""}`,
    `${f(s.shareP50, 2)} / ${f(s.shareMax, 1)}`,
    h,
    s.abort ? `${f(s.abort.p50, 2)} (max ${f(s.abort.max, 2)})` : "—",
    s.recover ? `${f(s.recover.p50, 2)} (max ${f(s.recover.max, 2)})` : "—",
    s.cap ? `${s.cap.held && s.cap.stopped ? "held" : "NOT HELD"} at ${f(s.cap.peakMiB)} MiB` : "—",
  ];
}
export const SUMMARY_HEAD = ["path", "call µs p50 / p99 (raf)", "hot loop µs", "misses / ticks", "frame share % p50 / max", "after 250 ms stall: catch-up frame share",
  "hang abort ms", "recovery ms", "memory cap"];
