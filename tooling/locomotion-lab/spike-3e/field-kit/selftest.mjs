// Runs the kit once in a throwaway Chrome (headless by default) driven over the DevTools protocol,
// against serve.mjs, and saves the JSON through the page's own "Send to PC" POST.
// Usage (from field-kit/): node selftest.mjs [--https] [--host 127.0.0.1|lan|<ip>] [--full]
//   [--no-headers] [--load N] [--name label] [--headed] [--ignore-cert]
//  --https        open the https:// URL; the certificate interstitial is passed the way a user does it
//                 ("Proceed"), unless --ignore-cert (CDP Security.setIgnoreCertificateErrors)
//  --host lan     serve with --lan and open the first LAN IP (as a phone on the Wi-Fi would)
// Writes field-kit/results/selftest/<label>-<timestamp>.json (results/ itself is for device results). Closes the Chrome it started, the server, and
// deletes the temporary profile.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, lanAddresses } from "./serve.mjs";
import { summarize, summaryCells, SUMMARY_HEAD } from "./web/summary.js";

const kit = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const has = (n) => argv.includes(n);
const headed = has("--headed"), useHttps = has("--https"), full = has("--full");
let host = opt("--host") || "127.0.0.1";
const lan = host !== "127.0.0.1" && host !== "localhost";
if (host === "lan") {
  const a = lanAddresses().find((x) => !x.virtual) || lanAddresses()[0];
  if (!a) { console.error("no LAN address"); process.exit(1); }
  host = a.address;
}
const label = opt("--name") || `selftest-${headed ? "headed" : "headless"}-${full ? "full" : "quick"}-${useHttps ? "https" : "http"}-${lan ? "lan" : "local"}${has("--no-headers") ? "-noheaders" : ""}`;
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = +(process.env.PORT || 8750);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- minimal CDP client ----------------------------------------------------------------------
function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? p.reject(new Error(`${msg.error.message}`)) : p.resolve(msg.result);
    } else for (const l of listeners) l(msg);
  };
  return new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error("CDP websocket error"));
    ws.onopen = () => resolve({
      send: (method, params = {}, sessionId) => new Promise((res, rej) => {
        const i = ++id; pending.set(i, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
      }),
      on: (f) => listeners.push(f),
      close: () => ws.close(),
    });
  });
}

let done;
const finished = new Promise((r) => (done = r));
const srv = await startServer({ port: PORT, httpsPort: PORT + 3, lan, headers: !has("--no-headers"), resultsDir: path.join(kit, "results", "selftest"), onResults: (r) => done(r) });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fieldkit-chrome-"));
const args = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"];
if (!headed) args.unshift("--headless=new");
const chrome = spawn(CHROME, args, { stdio: "ignore" });
const cleanup = async () => {
  try { await cdp?.send("Browser.close"); } catch {}
  for (let i = 0; i < 50 && chrome.exitCode === null; i++) await sleep(100);
  if (chrome.exitCode === null) try { execFileSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  try { cdp?.close(); } catch {}
  await srv.close();
  for (let i = 0; i < 20; i++) { try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(250); } }
};

let cdp = null;
let env = {};
try {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const [dport, wsPath] = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
  cdp = await cdpConnect(`ws://127.0.0.1:${dport}${wsPath}`);
  const { targetInfos } = await cdp.send("Target.getTargets");
  const page = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
  const S = (m, p) => cdp.send(m, p, sessionId);
  const logs = [];
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") logs.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    if (msg.method === "Runtime.consoleAPICalled" && /error|warn/.test(msg.params.type)) logs.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  });
  await S("Page.enable"); await S("Runtime.enable");
  if (has("--ignore-cert")) await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
  const params = new URLSearchParams({ auto: "1", post: "1", name: label });
  if (!full) params.set("quick", "1");
  if (opt("--load")) params.set("load", opt("--load"));
  const url = `${useHttps ? `https://${host}:${PORT + 3}` : `http://${host}:${PORT}`}/?${params}`;
  console.log(`chrome pid ${chrome.pid}: ${url}`);
  const evalJs = async (expr) => (await S("Runtime.evaluate", { expression: expr, returnByValue: true })).result.value;
  await S("Page.navigate", { url });
  env.certBypass = has("--ignore-cert") ? "cdp-ignore" : "none";
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    const st = await evalJs(`({ href: location.href, title: document.title, ctl: typeof certificateErrorPageController })`).catch(() => null);
    if (!st) continue;
    if (st.ctl === "object") {
      // the SSL interstitial: do what "Advanced -> Proceed to <host> (unsafe)" does
      await evalJs("certificateErrorPageController.proceed()").catch(() => {});
      env.certBypass = "interstitial-proceed";
      continue;
    }
    if (st.title.startsWith("Movement cell field kit") && st.href.startsWith(useHttps ? "https:" : "http:")) {
      await sleep(800);
      Object.assign(env, await evalJs(`({ secureContext: isSecureContext, crossOriginIsolated: crossOriginIsolated, version: document.getElementById("version").textContent })`));
      break;
    }
  }
  console.log("page env:", JSON.stringify(env));
  const timeout = setTimeout(() => done({ error: "timeout" }), (full ? 20 : 6) * 60 * 1000);
  const res = await finished;
  clearTimeout(timeout);
  if (logs.length) console.log("page console:\n  " + logs.slice(0, 20).join("\n  "));
  console.log(`-> ${res.error ? res.error : `${res.durationS} s; flags: ${(res.flags || []).join(",") || "none"}; warnings: ${(res.warnings || []).join(" | ") || "none"}`}`);
  if (!res.error) {
    console.log(`   version: ${res.build && res.build.text}`);
    for (const k of ["micro", "limits", "paced", "hitch"]) for (const e of res[k]) if (!e.ok) console.log(`   ${k} ${e.cfg.path} ${e.cfg.mode || ""}: FAILED ${String(e.error).split("\n")[0]}`);
    console.log("   " + SUMMARY_HEAD.join(" | "));
    for (const r of summarize(res)) console.log("   " + summaryCells(r).join(" | "));
  }
} finally {
  await cleanup();
}
