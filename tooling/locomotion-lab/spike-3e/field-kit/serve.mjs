// Field-kit server: serves field-kit/dist over HTTP and HTTPS (self-signed) with COOP/COEP/CORP, and
// saves results the page sends back ("Send to PC") to field-kit/results/<device>-<timestamp>.json.
//
// Usage (from field-kit/): node serve.mjs [--lan] [--port 8740] [--https-port 8743]
//   --lan          listen on every interface so phones on the same Wi-Fi can connect (default: 127.0.0.1)
//   --no-https     HTTP only
//   --no-headers   no COOP/COEP (a plain static host: timers stay coarse)
//   --results dir  where POSTed results go (default field-kit/results)
//   --new-cert     regenerate the self-signed certificate
// Why HTTPS: http://192.168.x.x is not a secure context, so no SharedArrayBuffer/crossOriginIsolated,
// and performance.now() is coarsened (Chrome ~100 us, Safari 1 ms); COOP/COEP give the fine timer.
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const kit = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(kit, "dist");
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm", ".json": "application/json" };
const MAX_BODY = 8 << 20;

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9а-яё]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40);

function deviceLabel(r) {
  const d = r.device || {};
  return slug(r.deviceName) || slug(d.uaData && (d.uaData.model || d.uaData.platform)) || "device";
}

function handler({ headers, resultsDir, onResults, info }) {
  let seq = 0;
  return (req, res) => {
    const url = new URL(req.url, "http://x");
    const h = headers
      ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
      : {};
    h["Cache-Control"] = "no-cache";
    if (url.pathname === "/__info") {
      res.writeHead(200, { ...h, "Content-Type": "application/json" }).end(JSON.stringify(info));
      return;
    }
    if (url.pathname === "/__results") {
      if (req.method !== "POST") { res.writeHead(405, h).end(); return; }
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) { res.writeHead(413, h).end("too large"); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        if (size > MAX_BODY) return;
        let r;
        try { r = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { res.writeHead(400, h).end("bad json"); return; }
        if (!r || r.kit !== "movement-cell-field-kit") { res.writeHead(400, h).end("not a field-kit result"); return; }
        if (r.format !== 2) { res.writeHead(409, h).end("old kit version: reload the page and run again"); return; }
        let saved = null;
        if (resultsDir) {
          fs.mkdirSync(resultsDir, { recursive: true });
          let file = path.join(resultsDir, `${deviceLabel(r)}-${stamp()}.json`);
          if (fs.existsSync(file)) file = file.replace(/\.json$/, `-${++seq}.json`);
          fs.writeFileSync(file, JSON.stringify(r, null, 1));
          saved = path.relative(kit, file).replace(/\\/g, "/");
          const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
          console.log(`[${new Date().toLocaleTimeString()}] result from ${ip} (${r.deviceName || "unnamed"}) -> field-kit/${saved}`);
        }
        res.writeHead(200, { ...h, "Content-Type": "application/json" }).end(JSON.stringify({ saved }));
        if (onResults) onResults(r);
      });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, h).end(); return; }
    let rel;
    try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html"; } catch { res.writeHead(400, h).end(); return; }
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, h).end("not found"); return; }
    res.writeHead(200, { ...h, "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    if (req.method === "HEAD") { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  };
}

// IPv4 LAN addresses, likely Wi-Fi/Ethernet first (virtual adapters last).
export function lanAddresses() {
  const virt = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Docker|Loopback|Bluetooth|tailscale|ZeroTier|vpn/i;
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) list.push({ name, address: a.address, virtual: virt.test(name) });
  }
  const rank = (x) => (x.virtual ? 10 : 0) + (x.address.startsWith("192.168.") ? 0 : x.address.startsWith("10.") ? 1 : 2);
  return list.sort((a, b) => rank(a) - rank(b));
}

// Self-signed certificate covering localhost, 127.0.0.1 and the current LAN IPs; cached in
// field-kit/.cert/ so phones keep the accepted exception across restarts while the IPs stay the same.
async function certificate(ips, fresh) {
  const dir = path.join(kit, ".cert");
  const metaFile = path.join(dir, "meta.json");
  const want = ["127.0.0.1", ...ips];
  if (!fresh && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      if (want.every((ip) => meta.ips.includes(ip)) && Date.parse(meta.notAfter) > Date.now() + 86400e3)
        return { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")), fingerprint: meta.fingerprint, fresh: false };
    } catch {}
  }
  const { default: selfsigned } = await import("selfsigned");
  const notBefore = new Date(Date.now() - 86400e3);
  const notAfter = new Date(Date.now() + 365 * 86400e3);
  const pems = await selfsigned.generate([{ name: "commonName", value: "movement-cell-field-kit" }], {
    keyType: "rsa", keySize: 2048, algorithm: "sha256", notBeforeDate: notBefore, notAfterDate: notAfter,
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, ...want.map((ip) => ({ type: 7, ip }))] },
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "key.pem"), pems.private);
  fs.writeFileSync(path.join(dir, "cert.pem"), pems.cert);
  fs.writeFileSync(metaFile, JSON.stringify({ ips: want, notAfter: notAfter.toISOString(), fingerprint: pems.fingerprint }, null, 1));
  return { key: pems.private, cert: pems.cert, fingerprint: pems.fingerprint, fresh: true };
}

const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => { server.off("error", reject); resolve(); });
});

// Starts HTTP (and HTTPS unless httpsPort is null). Returns { close(), httpPort, httpsPort, cert }.
export async function startServer({ port = 8740, httpsPort = 8743, lan = false, headers = true, resultsDir = path.join(kit, "results"), onResults = null, newCert = false } = {}) {
  const host = lan ? "0.0.0.0" : "127.0.0.1";
  const handle = handler({ headers, resultsDir, onResults, info: { httpPort: port, httpsPort } });
  const servers = [];
  const httpServer = http.createServer(handle);
  await listen(httpServer, port, host);
  servers.push(httpServer);
  let cert = null;
  if (httpsPort != null) {
    cert = await certificate(lan ? lanAddresses().map((a) => a.address) : [], newCert);
    const httpsServer = https.createServer({ key: cert.key, cert: cert.cert }, handle);
    // a phone that has not accepted the certificate yet aborts the handshake: not worth logging
    httpsServer.on("tlsClientError", () => {});
    try { await listen(httpsServer, httpsPort, host); }
    catch (e) { await new Promise((r) => httpServer.close(r)); throw e; }
    servers.push(httpsServer);
  }
  return {
    httpPort: port, httpsPort, cert,
    close: () => Promise.all(servers.map((s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections(); }))),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const port = +(opt("--port") || 8740);
  const httpsPort = argv.includes("--no-https") ? null : +(opt("--https-port") || port + 3);
  const lan = argv.includes("--lan");
  if (!fs.existsSync(path.join(root, "version.json"))) { console.error("field-kit/dist is missing: run node build.mjs (in field-kit/)"); process.exit(1); }
  let srv;
  try {
    srv = await startServer({ port, httpsPort, lan, headers: !argv.includes("--no-headers"), resultsDir: opt("--results") ? path.resolve(opt("--results")) : undefined, newCert: argv.includes("--new-cert") });
  } catch (e) {
    console.error(e.code === "EADDRINUSE" ? `Port busy: ${e.port}. Pick another with --port N (https uses N+3 or --https-port).` : e.message);
    process.exit(1);
  }
  const ips = lan ? lanAddresses() : [];
  const line = "-".repeat(72);
  console.log(line);
  const ver = JSON.parse(fs.readFileSync(path.join(root, "version.json"), "utf8"));
  console.log(`Movement cell ${ver.text}`);
  console.log("  (the page shows the same line at the top: check it on every device)");
  console.log(`  this PC:  ${httpsPort ? `https://127.0.0.1:${httpsPort}/   ` : ""}http://127.0.0.1:${port}/`);
  if (lan) {
    if (!ips.length) console.log("  no LAN IPv4 address found: is Wi-Fi connected?");
    for (const a of ips) {
      console.log(`  ${a.name}${a.virtual ? " (virtual adapter, phones cannot reach it)" : ""}:`);
      if (httpsPort) console.log(`      https://${a.address}:${httpsPort}/${a.virtual ? "" : "    <- open this on the phone"}`);
      console.log(`      http://${a.address}:${port}/     (fallback: coarse timer)`);
    }
  } else {
    console.log("  LAN is off: restart with --lan to let phones on the same Wi-Fi connect.");
  }
  console.log(`  results:  POST from the page ("Send to PC") -> field-kit/${path.relative(kit, opt("--results") ? path.resolve(opt("--results")) : path.join(kit, "results")).replace(/\\/g, "/")}/`);
  if (httpsPort) {
    console.log(line);
    console.log(`Certificate: self-signed${srv.cert.fresh ? " (new)" : " (reused from field-kit/.cert)"}, SHA-1 ${srv.cert.fingerprint}`);
    console.log("The browser will warn that the connection is not private. That is expected:");
    console.log("  Chrome/Edge (Android, desktop): Advanced -> Proceed to <ip> (unsafe)");
    console.log("  Safari (iPhone/iPad/Mac): Show Details -> visit this website -> Visit Website");
    console.log("  Firefox: Advanced... -> Accept the Risk and Continue");
  }
  if (lan) {
    console.log(line);
    console.log("Windows Firewall may ask about node.exe on the first run: allow it on Private networks.");
    console.log("If the phone cannot connect: the Wi-Fi profile must be Private (Settings -> Network -> Wi-Fi ->");
    console.log("network properties), both devices on the same network, no guest/AP isolation on the router.");
    const best = ips.find((a) => !a.virtual);
    if (best && httpsPort) {
      const url = `https://${best.address}:${httpsPort}/`;
      try {
        const { default: qr } = await import("qrcode-terminal");
        qr.generate(url, { small: true }, (s) => console.log(`${line}\nScan to open ${url}\n${s}`));
      } catch { /* QR is optional */ }
    }
  }
  console.log(line);
  console.log("Ctrl+C to stop.");
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("\nStopping...");
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGBREAK", stop);
}
