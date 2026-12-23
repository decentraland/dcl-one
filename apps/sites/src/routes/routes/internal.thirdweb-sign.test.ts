import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  requireWalletForToken: vi.fn(),
  signMessageEnclave: vi.fn(),
  signTypedDataEnclave: vi.fn(),
}));

vi.mock("@/data/lib/auth/thirdweb/api", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/thirdweb/api")>()),
  ...api,
}));
const secret = vi.hoisted(() => ({ key: "sk-example123" }));
vi.mock("@/data/lib/auth/thirdweb/config", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/thirdweb/config")>()),
  thirdwebSecretKey: () => secret.key,
}));

import { ThirdwebError } from "@/data/lib/auth/thirdweb/api";
import { action } from "./internal.thirdweb-sign";

const WALLET = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const TOKENS: Record<string, string> = { "token-a": WALLET, "token-b": OTHER };

function post(body: unknown, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) {
  const request = new Request("https://decentraland.org/internal/thirdweb-sign", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return action({ request, params: {}, context: {} } as never);
}

async function answer(result: unknown) {
  const r = result as { init?: { status?: number }; data?: unknown };
  return { status: r.init?.status ?? 200, body: r.init ? r.data : result };
}

const message = { kind: "message", token: "token-a", from: WALLET, message: "hello" };
const typed = { kind: "typedData", token: "token-a", from: WALLET, typedData: { domain: {}, types: {}, primaryType: "X", message: {} }, chainId: 137 };

describe("/internal/thirdweb-sign", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    secret.key = "sk-example123";
    api.requireWalletForToken.mockImplementation(async (token: string) => TOKENS[token] ?? null);
    api.signMessageEnclave.mockResolvedValue("0xsig");
    api.signTypedDataEnclave.mockResolvedValue("0xtyped");
  });

  it("signs a message and typed data for the wallet the token belongs to, whatever case `from` is spelled in", async () => {
    expect(await answer(await post({ ...message, from: WALLET.toUpperCase().replace("0X", "0x") }))).toEqual({
      status: 200,
      body: { signature: "0xsig" },
    });
    expect(await answer(await post(typed, {}))).toEqual({ status: 200, body: { signature: "0xtyped" } });
    expect(api.requireWalletForToken).toHaveBeenCalledWith("token-a", expect.anything(), "sk-example123");
    expect((await answer(await post({ ...message, chainId: 137 }))).status).toBe(200);
    expect(api.signMessageEnclave).toHaveBeenLastCalledWith("token-a", WALLET, "hello", 137, expect.anything(), "sk-example123");
  });

  it("refuses a `from` that belongs to another token and asks the vendor to sign nothing", async () => {
    expect((await answer(await post({ ...message, token: "token-b" }))).status).toBe(403);
    expect((await answer(await post({ ...typed, from: OTHER }))).status).toBe(403);
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
    expect(api.signTypedDataEnclave).not.toHaveBeenCalled();
  });

  it("answers 401 for a token the vendor has no wallet for or rejects, without signing", async () => {
    expect((await answer(await post({ ...message, token: "unknown" }))).status).toBe(401);
    api.requireWalletForToken.mockRejectedValueOnce(new ThirdwebError("expired", 401));
    expect((await answer(await post(message))).status).toBe(401);
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
  });

  it("reports a vendor outage as an upstream failure, not as a rejected session", async () => {
    api.requireWalletForToken.mockRejectedValueOnce(new ThirdwebError("unreachable", 0));
    expect((await answer(await post(message))).status).toBe(502);
    api.requireWalletForToken.mockRejectedValueOnce(new ThirdwebError("busy", 503));
    expect((await answer(await post(message))).status).toBe(503);
    api.requireWalletForToken.mockRejectedValueOnce(new Error("malformed answer"));
    expect((await answer(await post(message))).status).toBe(502);
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
  });

  it("refuses a browser request from another site before reading the token", async () => {
    for (const site of ["cross-site", "same-site", "none"]) {
      expect((await answer(await post(message, { "sec-fetch-site": site }))).status, site).toBe(403);
    }
    expect(api.requireWalletForToken).not.toHaveBeenCalled();
  });

  it("rejects each incomplete body with 400 before asking the vendor anything", async () => {
    const bodies = [
      { kind: "message", from: WALLET, message: "x" },
      { kind: "message", token: "token-a", message: "x" },
      { kind: "message", token: "token-a", from: WALLET },
      { ...typed, typedData: undefined },
      { ...typed, chainId: undefined },
      { ...message, chainId: "1" },
      { ...message, chainId: 0 },
      { ...message, chainId: 1.5 },
      { ...typed, chainId: -137 },
      { ...message, kind: "other" },
    ];
    for (const body of bodies) expect((await answer(await post(body))).status, JSON.stringify(body)).toBe(400);
    expect(api.requireWalletForToken).not.toHaveBeenCalled();
  });

  it("answers 503 without a secret key, after the cross-site check and before reading the token", async () => {
    secret.key = "";
    expect((await answer(await post(message, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
    expect((await answer(await post(message))).status).toBe(503);
    expect(api.requireWalletForToken).not.toHaveBeenCalled();
  });
});
