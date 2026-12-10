// Serves the exact Content-Security-Policy that deploy/web/service_worker.js applies to
// sandbox_worker.bundle.js directly from the HTTP server, so cold first visits enforce the
// sandbox policy immediately without needing a service-worker activation reload.
import type { ServerResponse } from "node:http";
import path from "node:path";

export const SANDBOX_POLICY =
  "default-src 'none'; script-src 'unsafe-eval' 'wasm-unsafe-eval'; " +
  "connect-src http: https: ws: wss: data: blob:";

export function setSandboxPolicyHeader(res: ServerResponse, filePath: string): void {
  const base = path.basename(filePath);
  if (base === "sandbox_worker.bundle.js") {
    res.setHeader("Content-Security-Policy", SANDBOX_POLICY);
  } else if (base === "headless.html" && path.basename(path.dirname(filePath)) === "engine") {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Document-Isolation-Policy", "isolate-and-credentialless");
  }
}
