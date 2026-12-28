import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getWalletForToken } from "@/data/lib/auth/thirdweb/api";
import { action as callback } from "./auth.callback";
import { action as sign } from "./internal.thirdweb-sign";

const address = "0x00000000000000000000000000000000000000aa";
const provider = vi.fn(async (url: string, init: RequestInit) => {
  const headers = new Headers(init.headers);
  if (headers.get("authorization") !== "Bearer session" || headers.get("x-secret-key") !== "project-secret") {
    return Response.json({}, { status: 401 });
  }
  if (url === "https://api.thirdweb.com/v1/wallets/me") return Response.json({ result: { address } });
  if (url === "https://api.thirdweb.com/v1/wallets/sign-message") return Response.json({ result: { signature: "signed" } });
  throw new Error("Unexpected provider call");
});

beforeEach(() => {
  vi.stubEnv("NODE_POSTURE", "mirror");
  vi.stubEnv("THIRDWEB_CLIENT_ID", "client");
  vi.stubEnv("THIRDWEB_SECRET_KEY", "project-secret");
  vi.stubGlobal("fetch", provider);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  provider.mockClear();
});

function post(path: string, token = "session") {
  return { request: new Request("https://node.example" + path, {
    method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ kind: "message", from: address, message: "hello", token }),
  }) } as never;
}

it("authenticates both the session lookup and signing request on the mirror", async () => {
  expect(await sign(post("/internal/thirdweb-sign"))).toEqual({ signature: "signed" });
  expect(provider).toHaveBeenCalledTimes(2);
  for (const [, init] of provider.mock.calls) expect(init.redirect).toBe("error");
});

it("authenticates the server lookup when verifying the callback wallet", async () => {
  const response = await callback(post("/auth/callback"));
  expect(await response.json()).toEqual({ ok: true, address });
});

it("keeps the project secret out of browser lookups", async () => {
  await getWalletForToken("session");
  const headers = new Headers(provider.mock.calls[0][1].headers);
  expect(headers.get("x-client-id")).toBe("client");
  expect(headers.has("x-secret-key")).toBe(false);
});

it("never looks up a wallet with project credentials alone", async () => {
  expect(await sign(post("/internal/thirdweb-sign", ""))).toMatchObject({ init: { status: 401 } });
  expect(provider).not.toHaveBeenCalled();
});
