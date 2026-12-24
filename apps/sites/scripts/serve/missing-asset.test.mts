// @vitest-environment node
// The built server on a file of another build: while a release replaces pods, a page asks this build for files it never
// had, and a cache in front must not keep the 404 for the pods that do have them.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("main.mts", import.meta.url));
let root: string;
let server: ChildProcess;
let origin: string;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "serve-missing-"));
  mkdirSync(join(root, "client/assets"), { recursive: true });
  writeFileSync(join(root, "client/assets/entry-Ab12Cd34.js"), "export {};");
  // The least a server build holds: one route, for any path, that answers as the site's 404 page does.
  writeFileSync(
    join(root, "index.mjs"),
    `const loader = () => new Response("routed", { status: 404 });
export const assetsBuildDirectory = ${JSON.stringify(join(root, "client"))};
export const publicPath = "/", basename = "/", ssr = true, isSpaMode = false, prerender = [], future = {};
export const routes = { any: { id: "any", path: "*", module: { loader } } };
export const routeDiscovery = { mode: "initial" }, assets = { version: "1", entry: { module: "", imports: [] }, routes: {}, url: "" };
export const entry = { module: {} };`,
  );
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [MAIN, join(root, "index.mjs")], {
    env: { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(server.stdout!, "data");
});
afterAll(async () => {
  if (server.exitCode === null) {
    server.kill("SIGKILL");
    await once(server, "exit");
  }
  rmSync(root, { recursive: true, force: true });
});

describe("the built server's /assets", () => {
  it.each(["/assets/entry-Zy98Xw76.js", "/assets/avatar-preview/preview-Zy98Xw76.css"])("answers a file it doesn't have with a 404 no cache keeps: %s", async (path) => {
    const response = await fetch(`${origin}${path}`);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text(), "no route is asked for it").not.toBe("routed");
  });

  it("keeps a file it has for a year", async () => {
    const response = await fetch(`${origin}/assets/entry-Ab12Cd34.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("leaves every other missing path to the routes", async () => {
    const response = await fetch(`${origin}/assets-of-mine`);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("routed");
  });
});
