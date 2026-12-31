import { expect, it } from "vitest";

import { testRequestHandler } from "@/core/lib/server-build.test-helper";
import * as storage from "./storage.$";

const { headers, loader } = storage;

const wallet = "0x" + "1".repeat(40);
function visit(path: string, signedIn = false) {
  const request = new Request("https://unit.test" + path, { headers: signedIn ? { cookie: "dcl_wallet=" + wallet } : {} });
  try { return loader({ request, url: new URL(request.url) } as never); }
  catch (error) { if (error instanceof Response) return error; throw error; }
}

it.each(["", "/select", "/env?realm=demo.dcl.eth", "/env?position=-7%2C9", "/scene", "/players", "/players/" + wallet])(
  "requires login and returns to /storage%s", suffix => {
    const path = "/storage" + suffix;
    const response = visit(path);
    expect(response?.status).toBe(302);
    expect(response?.headers.get("Location")).toBe("/auth/login?redirectTo=" + encodeURIComponent(path));
    expect(visit(path, true)).toBeNull();
    expect(headers()["Cache-Control"]).toBe("private, no-store");
  },
);

it("keeps invalid player paths and unknown sections out of the console", () => {
  expect(visit("/storage/players/invalid", true)?.status).toBe(404);
  expect(visit("/storage/values", true)?.status).toBe(404);
});

// What the browser asks the server for when a link on the page is followed, through the server's own pipeline.
const follow = (path: string, signedIn = true) =>
  testRequestHandler({ default: () => new Response(null) }, [
    { id: "root", path: "", module: { default: () => null }, loader: false },
    { id: "routes/storage.$", parentId: "root", path: "storage/*", module: storage },
  ])(new Request("https://unit.test" + path, { headers: signedIn ? { cookie: "dcl_wallet=" + wallet } : {} }));

it.each([
  "/storage.data", "/storage/select.data", "/storage/env.data?realm=demo.dcl.eth&position=0%2C0", "/storage/env/_.data?realm=demo.dcl.eth",
  "/storage/scene.data?realm=main&position=-7%2C9", "/storage/players.data", "/storage/players/" + wallet + ".data",
])("opens %s when a link is followed", async path => {
  expect((await follow(path)).status).toBe(200);
});

it("keeps unknown sections out when a link is followed", async () => {
  expect((await follow("/storage/values.data")).status).toBe(404);
});

it("returns to the page, not its data, when a followed link requires login", async () => {
  const body = await (await follow("/storage/env.data?realm=demo.dcl.eth", false)).text();
  expect(body).toContain("/auth/login?redirectTo=" + encodeURIComponent("/storage/env?realm=demo.dcl.eth"));
});
