// @vitest-environment node
// The contract with the static handler itself: it keeps the validator set before it, answers
// conditional requests against it, and a request it leaves to the routes carries none.
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentEtag, dropEtag } from "./content-etag.mts";
import { SANDBOX_POLICY, setSandboxPolicyHeader } from "./sandbox-policy.mts";

const serve = createRequire(createRequire(import.meta.url).resolve("@react-router/serve/package.json"));
const express = serve("express");

const GLUE = "export const page_functions_a0423bc3 = 1;";
let root: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "serve-static-"));
  mkdirSync(join(root, "play/engine"), { recursive: true });
  writeFileSync(join(root, "play/build.js"), GLUE);
  writeFileSync(join(root, "play/engine/sandbox_worker.bundle.js"), GLUE);
  writeFileSync(join(root, "play/engine/headless.html"), "<!doctype html>");
  utimesSync(join(root, "play/build.js"), new Date(1000), new Date(1000));
  const app = express();
  mkdirSync(join(root, ".well-known"));
  writeFileSync(join(root, ".well-known/build.json"), GLUE);
  utimesSync(join(root, ".well-known/build.json"), new Date(1000), new Date(1000));
  // As main.mts mounts them.
  const revalidated = { etag: false, lastModified: false, setHeaders: setSandboxPolicyHeader };
  app.use("/", contentEtag(root), express.static(root, revalidated), dropEtag);
  const wellKnown = join(root, ".well-known");
  app.use("/.well-known", contentEtag(wellKnown), express.static(wellKnown, revalidated), dropEtag);
  app.all("/{*splat}", (_req: unknown, res: { json(body: unknown): void }) => res.json({ route: true }));
  await new Promise<void>((listening) => {
    server = app.listen(0, "127.0.0.1", () => listening());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const expected = `W/"${createHash("sha256").update(GLUE).digest("hex").slice(0, 32)}"`;
// The validator of the file's size and the packaged build's time, and that time as a date.
const SIZED = `W/"${GLUE.length.toString(16)}-3e8"`;
const PACKAGED = new Date(1000).toUTCString();

// Not fetch(): with a conditional header it also sends `Cache-Control: no-cache`, and the static
// handler then answers 200 whatever the validator.
function revalidate(path: string, headers: Record<string, string>): Promise<{ status: number; etag?: string }> {
  return new Promise((done, fail) => {
    request(`${origin}${path}`, { headers }, (res) => {
      res.resume();
      done({ status: res.statusCode ?? 0, etag: res.headers.etag });
    })
      .on("error", fail)
      .end();
  });
}

describe("the static handler behind contentEtag", () => {
  it("sends the validator of the file's bytes", async () => {
    const response = await fetch(`${origin}/play/build.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(expected);
    expect(response.headers.get("last-modified")).toBeNull();
    expect(await response.text()).toBe(GLUE);
  });

  it("answers 304 to that validator", async () => {
    expect((await revalidate("/play/build.js", { "If-None-Match": expected })).status).toBe(304);
  });

  it("sends the file again to a validator of its size and time", async () => {
    expect(await revalidate("/play/build.js", { "If-None-Match": SIZED })).toEqual({ status: 200, etag: expected });
  });

  it("sends the file again to a revalidation by date alone", async () => {
    expect(await revalidate("/play/build.js", { "If-Modified-Since": PACKAGED })).toEqual({ status: 200, etag: expected });
  });

  it("validates /.well-known the same way", async () => {
    expect(await revalidate("/.well-known/build.json", { "If-None-Match": SIZED })).toEqual({ status: 200, etag: expected });
    expect((await revalidate("/.well-known/build.json", { "If-None-Match": expected })).status).toBe(304);
  });

  it("sends a file contentEtag does not name with no validator", async () => {
    // As sent, not resolved as a URL first: the static handler resolves the dot segment itself.
    const { port } = server.address() as AddressInfo;
    const response = await new Promise<IncomingMessage>((done, fail) => {
      request({ host: "127.0.0.1", port, path: "/play/./build.js" }, done).on("error", fail).end();
    });
    response.resume();
    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBeUndefined();
    expect(response.headers["last-modified"]).toBeUndefined();
  });

  it("leaves a route's response without a file validator", async () => {
    for (const path of ["/play/missing.js", "/play"]) {
      const response = await fetch(`${origin}${path}`, { redirect: "manual" });
      expect(response.headers.get("etag"), path).not.toBe(expected);
    }
    const routed = await fetch(`${origin}/play/missing.js`);
    expect(await routed.json()).toEqual({ route: true });
    expect(routed.headers.get("etag")).not.toMatch(/^W\/"[0-9a-f]{32}"$/);
  });

  it("sends the sandbox worker Content-Security-Policy on sandbox_worker.bundle.js only", async () => {
    const worker = await fetch(`${origin}/play/engine/sandbox_worker.bundle.js`);
    expect(worker.status).toBe(200);
    expect(worker.headers.get("content-security-policy")).toBe(SANDBOX_POLICY);

    const other = await fetch(`${origin}/play/build.js`);
    expect(other.headers.get("content-security-policy")).toBeNull();

    const headless = await fetch(`${origin}/play/engine/headless.html`);
    expect(headless.status).toBe(200);
    expect(headless.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(headless.headers.get("document-isolation-policy")).toBe("isolate-and-credentialless");
  });
});
