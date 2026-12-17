import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentEtag, dropEtag, staticFile } from "./content-etag.mts";

// A packaged build's one fixed modification time.
const PACKAGED = new Date(1000);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "content-etag-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(name: string, body: string) {
  mkdirSync(join(root, name, ".."), { recursive: true });
  writeFileSync(join(root, name), body);
  utimesSync(join(root, name), PACKAGED, PACKAGED);
}

async function etag(handler: ReturnType<typeof contentEtag>, url: string, method = "GET"): Promise<string | undefined> {
  const headers = new Map<string, string>();
  const res = { setHeader: (name: string, value: string) => headers.set(name, value) } as unknown as ServerResponse;
  await new Promise<void>((next) => void handler({ method, url } as IncomingMessage, res, () => next()));
  return headers.get("ETag");
}

describe("contentEtag", () => {
  it("tells two builds of a file apart when its length and time are the same", async () => {
    put("play/engine/pkg/build.js", "export const page_functions_0ff61584 = 1;");
    const before = await etag(contentEtag(root), "/play/engine/pkg/build.js");
    put("play/engine/pkg/build.js", "export const page_functions_a0423bc3 = 1;");
    const after = await etag(contentEtag(root), "/play/engine/pkg/build.js");
    expect(before).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(after).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(after).not.toBe(before);
  });

  it("names the same bytes the same way, across servers and queries", async () => {
    put("a.js", "same");
    put("b.js", "same");
    const handler = contentEtag(root);
    expect(await etag(handler, "/a.js?v=1")).toBe(await etag(contentEtag(root), "/b.js"));
    expect(await etag(handler, "/a.js", "HEAD")).toBe(await etag(handler, "/a.js"));
  });

  it("reads a file again once its size or time changes", async () => {
    put("a.js", "one");
    const handler = contentEtag(root);
    const first = await etag(handler, "/a.js");
    writeFileSync(join(root, "a.js"), "two");
    utimesSync(join(root, "a.js"), new Date(2000), new Date(2000));
    expect(await etag(handler, "/a.js")).not.toBe(first);
  });

  it("reads a file once while its size and time stay the same", async () => {
    put("a.js", "one");
    const handler = contentEtag(root);
    const first = await etag(handler, "/a.js");
    put("a.js", "two");
    expect(await etag(handler, "/a.js")).toBe(first);
    expect(await etag(contentEtag(root), "/a.js")).not.toBe(first);
  });

  it("tries a failed read again on the next request", async () => {
    put("a.js", "one");
    let reads = 0;
    const handler = contentEtag(root, async () => {
      if (++reads === 1) throw new Error("unreadable");
      return 'W/"second"';
    });
    expect(await etag(handler, "/a.js")).toBeUndefined();
    expect(await etag(handler, "/a.js")).toBe('W/"second"');
    expect(await etag(handler, "/a.js")).toBe('W/"second"');
    expect(reads).toBe(2);
  });

  it("warms every file but the skipped directories", async () => {
    put("play/engine/a.wasm", "one");
    put("assets/b.js", "one");
    const handler = contentEtag(root);
    const original = await etag(contentEtag(root), "/play/engine/a.wasm");
    await handler.warm([join(root, "assets")]);
    put("play/engine/a.wasm", "two");
    put("assets/b.js", "two");
    expect(await etag(handler, "/play/engine/a.wasm")).toBe(original);
    expect(await etag(handler, "/assets/b.js")).not.toBe(original);
  });

  it("reads the path as the static handler does, not as a URL", async () => {
    put("a/b.js", "nested");
    put("b.js", "top");
    const handler = contentEtag(root);
    expect(await etag(handler, "//a/b.js")).toBe(await etag(handler, "/a/b.js"));
    expect(await etag(handler, "//a/b.js")).not.toBe(await etag(handler, "/b.js"));
    expect(await etag(handler, "//[")).toBeUndefined();
    put("b.js#x", "fragment");
    expect(await etag(handler, "/b.js#x")).toBe(await etag(handler, "/b.js"));
  });

  it("answers a directory with its index page", async () => {
    put("ui-gallery/index.html", "<!doctype html>");
    const handler = contentEtag(root);
    expect(await etag(handler, "/ui-gallery/")).toBeDefined();
    expect(await etag(handler, "/ui-gallery")).toBeUndefined();
  });

  it("leaves what the static handler does not send to the routes", async () => {
    put("a.js", "one");
    put(".secret/a.js", "one");
    const handler = contentEtag(root);
    expect(await etag(handler, "/missing.js")).toBeUndefined();
    expect(await etag(handler, "/.secret/a.js")).toBeUndefined();
    expect(await etag(handler, "/x/../a.js")).toBeUndefined();
    expect(await etag(handler, "/%E0%A4%A")).toBeUndefined();
    expect(await etag(handler, "/a.js", "POST")).toBeUndefined();
  });
});

describe("staticFile", () => {
  it("stays under the root", () => {
    expect(staticFile("/root", "/a/b.js")).toBe(join("/root", "a", "b.js"));
    expect(staticFile("/root", "/%2e%2e/b.js")).toBeUndefined();
    expect(staticFile("/root", "/a%5C..%5Cb.js")).toBeUndefined();
    expect(staticFile("/root", "/")).toBe(join("/root", "index.html"));
  });
});

describe("dropEtag", () => {
  it("clears a validator the static handler did not use", () => {
    const removed: string[] = [];
    let passed = false;
    dropEtag({} as IncomingMessage, { removeHeader: (name: string) => removed.push(name) } as unknown as ServerResponse, () => (passed = true));
    expect(removed).toEqual(["ETag"]);
    expect(passed).toBe(true);
  });
});
