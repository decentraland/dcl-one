// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("checks the public origin before dispatching document and data actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sites-origin-"));
  const build = join(dir, "server.mjs");
  writeFileSync(build, `
    export const assetsBuildDirectory = ${JSON.stringify(dir)}, publicPath = "/", basename = "/";
    export const entry = { module: { default: (_req, status) => new Response(null, { status }), handleError() {} } };
    export const routes = {
      root: { id: "root", path: "", module: {} },
      discord: { id: "discord", parentId: "root", path: ":page",
        module: { default: () => null, action: () => new Response("captcha", { status: 422 }) } }
    };
    export const routeDiscovery = { mode: "initial" }, future = {}, assets = { routes: {} }, ssr = true;
  `);
  const server = spawn(process.execPath, [fileURLToPath(new URL("./main.mts", import.meta.url)), build], {
    env: { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", PORT: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const [line] = await once(server.stdout, "data");
    const base = String(line).trim().split(" ").at(-1)!;
    for (const path of ["/discord", "/discord.data", "/another-page"]) {
      const post = (origin: string, headers = {}) =>
        new Promise<number | undefined>((resolve, reject) => {
          request(base + path, { method: "POST", headers: { origin, ...headers } }, (response) => {
            response.resume();
            resolve(response.statusCode);
          }).on("error", reject).end("token=test");
        });
      const tls = { "x-forwarded-proto": "https" };
      expect(await post(base.replace("http:", "https:"), tls)).toBe(422);
      expect(await post("https://other.example", tls)).toBe(400);
      expect(await post("https://other.example", { ...tls, "x-forwarded-host": "other.example:443" })).toBe(400);
      expect(await post(base)).toBe(422);
    }
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
