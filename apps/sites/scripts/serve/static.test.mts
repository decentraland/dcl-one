// @vitest-environment node
// The contract with the static handler itself: it keeps the validator set before it, answers
// conditional requests against it, and a request it leaves to the routes carries none.
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentEtag, dropEtag } from "./content-etag.mts";

const serve = createRequire(createRequire(import.meta.url).resolve("@react-router/serve/package.json"));
const express = serve("express");

const GLUE = "export const page_functions_a0423bc3 = 1;";
let root: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "serve-static-"));
  mkdirSync(join(root, "play"));
  writeFileSync(join(root, "play/build.js"), GLUE);
  utimesSync(join(root, "play/build.js"), new Date(1000), new Date(1000));
  const app = express();
  app.use("/", contentEtag(root), express.static(root), dropEtag);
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

describe("the static handler behind contentEtag", () => {
  it("sends the validator of the file's bytes", async () => {
    const response = await fetch(`${origin}/play/build.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(expected);
    expect(await response.text()).toBe(GLUE);
  });

  it("answers 304 to that validator", async () => {
    const response = await fetch(`${origin}/play/build.js`, { headers: { "If-None-Match": expected } });
    expect(response.status).toBe(304);
  });

  it("sends the file again to a validator of its size and time", async () => {
    const sized = `W/"${GLUE.length.toString(16)}-3e8"`;
    const response = await fetch(`${origin}/play/build.js`, { headers: { "If-None-Match": sized } });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(expected);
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
});
