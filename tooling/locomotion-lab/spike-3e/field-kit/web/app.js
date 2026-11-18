// Field kit page: device info, runs the plan in fresh engine workers (forwarding rAF ticks in "raf"
// mode), renders the summary and exports JSON (Send to PC / Download / Copy).
import { AS_FUEL, AS_INIT_FUEL, AS_MAX_PAGES, QJS_FUEL, QJS_INIT_FUEL, QJS_MAX_PAGES, MAX_DELTA_MS } from "./layout.js";
import { PATHS, LABEL, SHORT, summarize, summaryCells, SUMMARY_HEAD } from "./summary.js";

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const LIMITS = ["as-fuel", "qjs"];
// stalls injected into the engine loop (a GC / loading hitch); jump pressed during each stall
const HITCHES = [{ atS: 0.4, ms: 50 }, { atS: 1.0, ms: 100 }, { atS: 1.6, ms: 250 }];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- device info (no PII) ---------------------------------------------------------------------
async function measureRaf(ms) {
  const iv = [];
  await new Promise((res) => {
    let prev = 0; const t0 = performance.now();
    const f = (t) => { if (prev) iv.push(t - prev); prev = t; if (performance.now() - t0 < ms) requestAnimationFrame(f); else res(); };
    requestAnimationFrame(f);
  });
  iv.sort((a, b) => a - b);
  const med = iv[Math.floor(iv.length / 2)] || 16.7;
  return { hz: +(1000 / med).toFixed(1), frames: iv.length };
}
function timerResolutionUs() {
  let min = Infinity;
  for (let i = 0; i < 2000; i++) { const a = performance.now(); let b = a; while (b === a) b = performance.now(); if (b - a < min) min = b - a; }
  return +(min * 1000).toFixed(1);
}
function gpuInfo() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2") || document.createElement("canvas").getContext("webgl");
    if (!gl) return { renderer: "no webgl" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const r = { renderer: gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER), vendor: gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR) };
    const lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext();
    return r;
  } catch (e) { return { renderer: `error: ${e.message}` }; }
}
async function deviceInfo(rafHz) {
  const d = {
    userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency || null, deviceMemoryGB: navigator.deviceMemory || null,
    crossOriginIsolated: !!self.crossOriginIsolated, secureContext: !!self.isSecureContext,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio, refreshHz: rafHz },
    touch: navigator.maxTouchPoints || 0, timerResolutionUs: timerResolutionUs(), gpu: gpuInfo(),
  };
  if (navigator.userAgentData) {
    d.uaData = { mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform };
    try {
      const h = await navigator.userAgentData.getHighEntropyValues(["platformVersion", "model", "architecture", "bitness", "fullVersionList"]);
      Object.assign(d.uaData, { platformVersion: h.platformVersion, model: h.model, architecture: h.architecture, bitness: h.bitness,
        browsers: (h.fullVersionList || []).filter((b) => !/Not.?A.?Brand/i.test(b.brand)).map((b) => `${b.brand} ${b.version}`) });
    } catch {}
  }
  try { if (navigator.getBattery) { const b = await navigator.getBattery(); d.battery = { charging: b.charging, level: Math.round(b.level * 100) }; } } catch {}
  return d;
}
function deviceRows(d) {
  return [
    ["Browser / OS", d.uaData ? `${(d.uaData.browsers || []).join(", ")} · ${d.uaData.platform} ${d.uaData.platformVersion || ""}` : d.userAgent],
    ["Model", d.uaData && d.uaData.model ? d.uaData.model : "—"],
    ["CPU threads / memory", `${d.cores ?? "?"} / ${d.deviceMemoryGB ? d.deviceMemoryGB + " GB+" : "?"}`],
    ["GPU", d.gpu.renderer],
    ["Screen", `${d.screen.w}×${d.screen.h} @${d.screen.dpr}x, ~${d.screen.refreshHz} Hz`],
    ["Secure / isolated", `${d.secureContext ? "yes" : "no (http)"} / ${d.crossOriginIsolated ? "yes" : "no"}`],
    ["Timer resolution", `${d.timerResolutionUs} µs`],
    ["Battery", d.battery ? `${d.battery.level}% ${d.battery.charging ? "charging" : "NOT charging"}` : "—"],
  ];
}

// ---- plan ------------------------------------------------------------------------------------
function makePlan(quick, rafHz) {
  const only = q.get("paths") ? q.get("paths").split(",") : PATHS;
  const paths = PATHS.filter((p) => only.includes(p));
  const modes = q.get("modes") ? q.get("modes").split(",") : quick ? ["raf", "spin144"] : ["raf", "spin60", "spin144"];
  const hitchModes = quick ? ["spin144"] : ["spin144", "spin60"];
  const dur = quick ? { raf: 2, spin60: 1.5, spin144: 1.5, micro: 0.3 } : { raf: 10, spin60: 6, spin144: 6, micro: 1 };
  const tasks = [];
  for (const p of paths) tasks.push({ kind: "micro", path: p, durationS: dur.micro, est: dur.micro + 0.5 });
  for (const p of paths.filter((x) => LIMITS.includes(x))) tasks.push({ kind: "limits", path: p, reps: quick ? 3 : 5, est: p === "qjs" ? 1.5 : 0.6 });
  for (const m of modes) for (const p of paths) tasks.push({ kind: "paced", path: p, mode: m, rafHz, durationS: dur[m], est: dur[m] + 0.5 });
  for (const m of hitchModes) for (const p of paths) tasks.push({ kind: "hitch", path: p, mode: m, rafHz, durationS: 2.2, hitches: HITCHES, est: 2.7 });
  return tasks;
}

function runTask(cfg) {
  return new Promise((resolve) => {
    const w = new Worker(new URL("./engine-worker.js", import.meta.url), { type: "module" });
    let rafOn = cfg.kind === "paced" && cfg.mode === "raf";
    const pump = () => { if (!rafOn) return; w.postMessage({ type: "frame" }); requestAnimationFrame(pump); };
    const done = (r) => { rafOn = false; clearTimeout(timer); w.terminate(); resolve(r); };
    const timer = setTimeout(() => done({ ok: false, timeout: true, error: `no answer in ${cfg.timeoutS}s (worker terminated)`, cfg }), cfg.timeoutS * 1000);
    w.onmessage = (m) => done(m.data);
    w.onerror = (e) => { e.preventDefault && e.preventDefault(); done({ ok: false, error: `worker error: ${e.message || "failed to load (module workers unsupported?)"}`, cfg }); };
    w.postMessage({ cfg });
    if (rafOn) requestAnimationFrame(pump);
  });
}
function startLoad(n) {
  const ws = [];
  for (let i = 0; i < n; i++) ws.push(new Worker(new URL("./load-worker.js", import.meta.url)));
  return () => ws.forEach((w) => w.terminate());
}

// ---- rendering -------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
function table(el, head, rows) {
  el.innerHTML = `<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody>`;
}
const fmt = (v, d = 0) => (v == null ? "—" : typeof v === "number" ? v.toFixed(d) : esc(v));
const failCell = (r) => `<span class="warn">${esc(r.error || "failed")}</span>`;
const bad = (v, cond) => `<span class="${cond ? "warn" : ""}">${v}</span>`;
const failedText = (f) => Object.entries(f || {}).map(([k, v]) => `${k} ${v}`).join(", ") || "0";

function render(report) {
  table($("t-summary"), SUMMARY_HEAD, summarize(report).map((s) => summaryCells(s).map((c, i) => (i === 3 && s.misses ? bad(esc(c), true) : esc(c)))));
  const paced = [];
  for (const r of report.paced) {
    if (!r.ok) { paced.push([esc(SHORT[r.cfg.path]), esc(r.cfg.mode), failCell(r), "", "", "", "", "", "", ""]); continue; }
    const x = r.result, l = x.latencyUs, b = x.tickBatch && x.tickBatch.perCallUs;
    paced.push([esc(SHORT[x.path]), `${x.mode} <span class="muted">${x.fps} fps</span>`, `${fmt(l.p50)} / ${fmt(l.p99)} / ${fmt(l.max)}`,
      b ? `${fmt(b.p50, 1)} / ${fmt(b.p99, 1)}` : "—", bad(x.misses, x.misses), `${x.late} / ${esc(failedText(x.failed))}`,
      `${fmt(x.sharePct.p50, 2)} / ${fmt(x.sharePct.p99, 2)} / ${fmt(x.sharePct.max, 2)}`,
      x.catchup.frames ? `${x.catchup.frames} (≤${x.catchup.maxTicks}) ${fmt(x.catchup.sharePct && x.catchup.sharePct.max, 2)}%` : "0",
      bad(`${x.dev.cont} / ${x.dev.discrete}`, x.dev.discrete), `${x.jumps}${x.jumpViolations ? ` <span class="warn">${x.jumpViolations} double</span>` : ""}`]);
  }
  table($("t-paced"), ["path", "frames", "call µs p50/p99/max", "batch p50/p99", "miss", "late / failed", "frame share % p50/p99/max", "catch-up frames (ticks) max %", "dev / discrete", "jumps"], paced);
  const hitch = [];
  for (const r of report.hitch) {
    if (!r.ok) { hitch.push([esc(SHORT[r.cfg.path]), esc(r.cfg.mode), failCell(r), "", "", ""]); continue; }
    const x = r.result;
    const cells = (x.hitches || []).map((h) => bad(esc(`${h.ticks} ticks, ${fmt(h.cellMs, 2)} ms = ${fmt(h.sharePct, 1)}%, miss ${h.misses}, jumps ${h.jumps}`), h.misses || h.jumps > 1));
    while (cells.length < 3) cells.push("—");
    hitch.push([esc(SHORT[x.path]), esc(x.mode), ...cells, bad(x.jumpViolations, x.jumpViolations)]);
  }
  table($("t-hitch"), ["path", "frames", ...HITCHES.map((h) => `${h.ms} ms stall`), "double jumps"], hitch);
  table($("t-micro"), ["path", "µs p50", "µs p99", "fuel/step p50 / max (budget)", "startup ms", "startup detail"], report.micro.map((r) => {
    if (!r.ok) return [esc(SHORT[r.cfg.path]), failCell(r), "", "", "", ""];
    const x = r.result, f = x.fuelPerStep, s = x.startup || {};
    const detail = Object.entries(s).filter(([k]) => k !== "totalMs").map(([k, v]) => `${k} ${v}`).join(", ");
    return [esc(SHORT[x.path]), fmt(x.perCallUs.p50, 2), fmt(x.perCallUs.p99, 2), f ? `${f.p50} / ${f.max} (${f.budget})` : "—", fmt(s.totalMs, 1), `<span class="muted">${esc(detail)}</span>`];
  }));
  table($("t-limits"), ["path", "limit", "hang: stopped, abort ms p50/max", "hang recovery ms p50/max", "alloc bomb: abort ms p50/max", "memory cap (unlimited fuel)", "reset after trap", "bad output"], report.limits.map((r) => {
    if (!r.ok) return [esc(SHORT[r.cfg.path]), "", failCell(r), "", "", "", "", ""];
    const x = r.result, h = x.hang, a = x.alloc, c = x.memCap;
    return [esc(SHORT[x.path]), `${x.fuel / 1e6}M fuel, ${x.capMiB} MiB`,
      bad(`${h.stopped}/${x.reps}: ${fmt(h.abortMs.p50, 2)} / ${fmt(h.abortMs.max, 2)}`, h.stopped < x.reps),
      bad(`${fmt(h.recoverMs.p50, 2)} / ${fmt(h.recoverMs.max, 2)}`, h.recovered < x.reps),
      bad(`${a.stopped}/${x.reps}: ${fmt(a.abortMs.p50, 2)} / ${fmt(a.abortMs.max, 2)} (${esc(a.how)})`, a.stopped < x.reps),
      bad(esc(`${c.held && c.stopped ? "held" : "NOT HELD"}: ${c.how} after ${c.ms} ms at ${c.peakMiB} MiB`), !(c.held && c.stopped)),
      bad(x.stateReset.pass ? `pass (${x.stateReset.recoverMs} ms)` : "FAIL", !x.stateReset.pass),
      bad(x.badOutput.refused && x.badOutput.stateKept ? "refused" : "ACCEPTED", !(x.badOutput.refused && x.badOutput.stateKept))];
  }));
  $("warnings").innerHTML = report.warnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join("");
  $("json").textContent = JSON.stringify(report, null, 1);
  $("out").hidden = false;
}

// ---- export ----------------------------------------------------------------------------------
function fileName(report) {
  const base = (report.deviceName || (report.device.uaData && (report.device.uaData.model || report.device.uaData.platform)) || "device")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "device";
  return `fieldkit-v2-${base}-${report.startedAt.slice(0, 16).replace(/[:T]/g, "")}.json`;
}
function download(report) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 1)], { type: "application/json" }));
  a.download = fileName(report);
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function copy(report) {
  const text = JSON.stringify(report);
  try { await navigator.clipboard.writeText(text); return "copied"; }
  catch {
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    const ok = document.execCommand && document.execCommand("copy");
    ta.remove();
    return ok ? "copied" : "copy failed: open Raw JSON and copy by hand";
  }
}
async function sendToPc(report) {
  try {
    const r = await fetch("./__results", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(report) });
    if (!r.ok) return { ok: false, text: `server answered ${r.status}: use Download/Copy instead` };
    const j = await r.json().catch(() => ({}));
    return { ok: true, text: j.saved ? `saved on the PC as field-kit/${j.saved}` : "sent" };
  } catch (e) {
    return { ok: false, text: `not sent (${e.message}): is serve.mjs still running? Use Download/Copy instead` };
  }
}

// ---- main ------------------------------------------------------------------------------------
async function main() {
  const version = await fetch("./version.json", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
  $("version").textContent = version ? version.text : "version.json missing: rebuild the kit";
  if (!version) $("version").className = "warn";
  $("status").textContent = "Measuring the display…";
  const raf = await measureRaf(1200);
  const device = await deviceInfo(raf.hz);
  table($("t-device"), ["", ""], deviceRows(device).map(([k, v]) => [esc(k), esc(v)]));
  const flags = [];
  if (!device.secureContext) flags.push("insecure-context");
  if (!device.crossOriginIsolated) flags.push("not-isolated");
  if (device.timerResolutionUs > 20) flags.push("coarse-timer");
  if (flags.length) {
    let https = "";
    if (location.protocol === "http:") {
      const info = await fetch("./__info").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (info && info.httpsPort) https = ` Open <b>https://${esc(location.hostname)}:${info.httpsPort}/</b> instead if you can (accept the certificate warning).`;
    }
    $("env").innerHTML = `<b>Limited mode:</b> ${esc(flags.join(", "))}. Timer step ${device.timerResolutionUs} µs, so single calls are coarse; per-tick batches of 16 calls are timed as well.${https}`;
    $("env").hidden = false;
  }
  const cores = device.cores || 4;
  for (const n of [...new Set([1, 2, 4, Math.max(1, cores - 2)])].sort((a, b) => a - b)) $("loadn").add(new Option(String(n), String(n), n === Math.min(4, Math.max(1, cores - 2))));
  if (q.get("load")) { $("load").checked = +q.get("load") > 0; $("loadn").value = q.get("load"); }
  $("quick").checked = q.has("quick");
  if (q.get("name")) $("devname").value = q.get("name").slice(0, 60);
  const updateEta = () => {
    const est = makePlan($("quick").checked, raf.hz).reduce((s, t) => s + t.est, 0);
    $("eta-en").textContent = $("eta-ru").textContent = est < 90 ? `${Math.ceil(est / 10) * 10} s / с` : `${Math.round(est / 60)} min / мин`;
    return est;
  };
  $("quick").onchange = updateEta;
  updateEta();
  $("run").disabled = false;
  $("status").textContent = "Ready.";

  let report = null;
  $("download").onclick = () => report && download(report);
  $("copy").onclick = async () => { if (report) $("copied").textContent = await copy(report); };
  $("send").onclick = async () => {
    if (!report) return;
    $("send").disabled = true;
    $("copied").textContent = "sending…";
    const r = await sendToPc(report);
    $("copied").textContent = r.text;
    $("copied").className = r.ok ? "good" : "warn";
    $("send").disabled = false;
  };

  async function run() {
    $("run").disabled = true; $("out").hidden = true;
    const quick = $("quick").checked;
    const loadN = $("load").checked ? +$("loadn").value : 0;
    const tasks = makePlan(quick, raf.hz);
    const total = tasks.reduce((s, t) => s + t.est, 0);
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    let hiddenEvents = 0;
    const onVis = () => { if (document.visibilityState !== "visible") hiddenEvents++; };
    document.addEventListener("visibilitychange", onVis);
    let lock = null;
    try { lock = navigator.wakeLock ? await navigator.wakeLock.request("screen") : null; } catch {}
    let battery0 = device.battery;
    try { if (navigator.getBattery) { const b = await navigator.getBattery(); battery0 = { charging: b.charging, level: Math.round(b.level * 100) }; } } catch {}
    const stopLoad = startLoad(loadN);
    const res = { micro: [], limits: [], paced: [], hitch: [] };
    let doneEst = 0;
    for (const cfg of tasks) {
      $("status").textContent = `${cfg.kind === "paced" ? `${cfg.mode}: ` : cfg.kind === "hitch" ? `hitch ${cfg.mode}: ` : cfg.kind === "limits" ? "limit test: " : "call cost: "}${LABEL[cfg.path]}`;
      res[cfg.kind].push(await runTask({ ...cfg, kind: cfg.kind === "hitch" ? "paced" : cfg.kind, timeoutS: (cfg.durationS || 2) + 30 }));
      doneEst += cfg.est;
      $("progress").value = doneEst / total;
      await sleep(100);
    }
    stopLoad();
    try { lock && (await lock.release()); } catch {}
    document.removeEventListener("visibilitychange", onVis);
    const warnings = [];
    if (hiddenEvents) warnings.push(`The tab was hidden ${hiddenEvents} time(s) during the run: results are not reliable, please re-run with the tab visible.`);
    if (battery0 && !battery0.charging) warnings.push("Not on charger: phones and laptops throttle on battery.");
    if (device.timerResolutionUs > 20) warnings.push(`Coarse timer (${device.timerResolutionUs} µs): read the batch column and the hot-loop table for per-call cost.`);
    for (const k of ["micro", "limits", "paced", "hitch"]) for (const r of res[k]) if (!r.ok) warnings.push(`${k} ${SHORT[r.cfg.path]}${r.cfg.mode ? ` ${r.cfg.mode}` : ""} failed: ${String(r.error).split("\n")[0]}`);
    for (const r of res.limits) {
      if (!r.ok) continue;
      const x = r.result;
      if (x.hang.stopped < x.reps || x.alloc.stopped < x.reps) warnings.push(`${SHORT[x.path]}: the limit did NOT stop every hang / allocation bomb.`);
      if (!(x.memCap.stopped && x.memCap.held)) warnings.push(`${SHORT[x.path]}: memory cap did not hold.`);
      if (!x.stateReset.pass) warnings.push(`${SHORT[x.path]}: state after a trap was NOT restored.`);
      if (!(x.badOutput.refused && x.badOutput.stateKept)) warnings.push(`${SHORT[x.path]}: a non-finite result was accepted.`);
    }
    for (const r of [...res.paced, ...res.hitch]) if (r.ok && r.result.jumpViolations) warnings.push(`${SHORT[r.result.path]} ${r.result.mode}: two jumps in one frame.`);
    report = {
      kit: "movement-cell-field-kit", format: 2, version: version && version.version, build: version,
      startedAt, durationS: +((performance.now() - t0) / 1000).toFixed(1),
      deviceName: $("devname").value.trim() || null, page: { protocol: location.protocol, local: /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) },
      device, flags,
      settings: { quick, loadWorkers: loadN, asFuel: AS_FUEL, asInitFuel: AS_INIT_FUEL, asCapMiB: AS_MAX_PAGES / 16, qjsFuel: QJS_FUEL, qjsInitFuel: QJS_INIT_FUEL,
        qjsCapMiB: QJS_MAX_PAGES / 16, maxDeltaMs: MAX_DELTA_MS, hitches: HITCHES, rafHz: raf.hz,
        missCriterion: "no accepted result (fuel/trap/refused/no reply) or finished after frame start + period - engine work" },
      hiddenEvents, battery: battery0 || null, warnings, ...res,
    };
    render(report);
    $("status").textContent = `Done in ${report.durationS} s. Press "Send to PC" (or Download / Copy).`;
    $("progress").value = 1;
    $("run").disabled = false;
    if (q.has("post")) $("copied").textContent = (await sendToPc(report)).text;
  }
  $("run").onclick = run;
  if (q.has("auto")) run();
}
main().catch((e) => { $("status").textContent = `Error: ${e && e.message}`; $("status").className = "warn"; });
