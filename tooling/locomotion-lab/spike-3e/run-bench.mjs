// Runs one or more plans in headless Chrome and writes results/<plan>.json.
// Usage: node run-bench.mjs smoke | node run-bench.mjs micro paced144 paced60 pacedRaf load144
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startServer } from "./server.mjs";

const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = +(process.env.PORT || 8737);
const names = process.argv.slice(2).length ? process.argv.slice(2) : ["smoke"];
const profile = path.resolve(".chrome-profile");
fs.mkdirSync("results", { recursive: true });

for (const name of names) {
  const plan = JSON.parse(fs.readFileSync(`plans/${name}.json`, "utf8"));
  let done;
  const finished = new Promise((r) => (done = r));
  const server = await startServer({ port: PORT, plan, onResults: done });
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu-vsync", "--disable-frame-rate-limit",
    `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--enable-logging=stderr", "--v=0",
    `http://127.0.0.1:${PORT}/`,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  chrome.stderr.on("data", (d) => { const s = String(d); if (/CONSOLE|Uncaught|Error/i.test(s) && !/gpu|GPU|dbus|Fontconfig/.test(s)) process.stderr.write(s); });
  const t0 = Date.now();
  const timeout = setTimeout(() => done({ error: "timeout" }), 30 * 60 * 1000);
  const res = await finished;
  clearTimeout(timeout);
  try { execFileSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  await new Promise((r) => server.close(r));
  fs.writeFileSync(`results/${name}.json`, JSON.stringify(res, null, 1));
  console.log(`${name}: ${((Date.now() - t0) / 1000).toFixed(0)} s -> results/${name}.json`);
}
