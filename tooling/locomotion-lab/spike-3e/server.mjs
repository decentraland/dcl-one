// Static server with COOP/COEP (crossOriginIsolated -> SharedArrayBuffer, Atomics.wait in workers).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

export function startServer({ port = 8737, plan = null, onResults = () => {} } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const headers = {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless", // as the explorer's service worker / vite config
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "no-store",
    };
    if (req.method === "POST" && url.pathname === "/results") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { res.writeHead(204, headers).end(); onResults(JSON.parse(body)); });
      return;
    }
    if (url.pathname === "/plan.json") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(plan));
      return;
    }
    const rel = url.pathname === "/" ? "web/index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = path.resolve(root, rel);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, headers).end(); return; }
    res.writeHead(200, { ...headers, "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const plan = JSON.parse(fs.readFileSync(path.join(root, "plans", (process.argv[2] || "quick") + ".json"), "utf8"));
  await startServer({ plan, onResults: (r) => console.log(JSON.stringify(r).slice(0, 500)) });
  console.log("http://127.0.0.1:8737/");
}
