import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getWalletForToken: vi.fn(),
  signMessageEnclave: vi.fn(),
  signTypedDataEnclave: vi.fn(),
}));

vi.mock("@/data/lib/auth/thirdweb/api", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/thirdweb/api")>()),
  ...api,
}));
vi.mock("@/data/lib/auth/thirdweb/config", () => ({ LOGIN_CHAIN_ID: 1, thirdwebSecretKey: () => "sk-example123" }));

import { action } from "./internal.thirdweb-sign";

const WALLET = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";

function post(body: unknown, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) {
  const request = new Request("https://decentraland.org/internal/thirdweb-sign", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return action({ request, params: {}, context: {} } as never);
}

async function status(result: unknown) {
  const r = result as { init?: { status?: number }; data?: unknown };
  return { status: r.init?.status ?? 200, body: r.init ? r.data : result };
}

const message = { kind: "message", token: "t", from: WALLET, message: "hello" };

describe("/internal/thirdweb-sign", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getWalletForToken.mockResolvedValue(WALLET);
    api.signMessageEnclave.mockResolvedValue("0xsig");
    api.signTypedDataEnclave.mockResolvedValue("0xtyped");
  });

  it("signs for the wallet the token belongs to, whatever case `from` is spelled in", async () => {
    expect(await status(await post({ ...message, from: WALLET.toUpperCase().replace("0X", "0x") }))).toEqual({
      status: 200,
      body: { signature: "0xsig" },
    });
    expect(await status(await post(message, {}))).toEqual({ status: 200, body: { signature: "0xsig" } });
  });

  it("refuses a `from` that is not the token's wallet and asks the vendor to sign nothing", async () => {
    expect((await status(await post({ ...message, from: OTHER }))).status).toBe(403);
    expect(
      (await status(await post({ kind: "typedData", token: "t", from: OTHER, typedData: {}, chainId: 1 }))).status,
    ).toBe(403);
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
    expect(api.signTypedDataEnclave).not.toHaveBeenCalled();
  });

  it("refuses a token the vendor does not recognise, or cannot be asked about, without signing", async () => {
    api.getWalletForToken.mockResolvedValue(null);
    expect((await status(await post(message))).status).toBe(401);
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
  });

  it("refuses a browser request from another site before reading the token", async () => {
    for (const site of ["cross-site", "same-site", "none"]) {
      expect((await status(await post(message, { "sec-fetch-site": site }))).status, site).toBe(403);
    }
    expect(api.getWalletForToken).not.toHaveBeenCalled();
    expect(api.signMessageEnclave).not.toHaveBeenCalled();
  });

  it("still rejects a body without token or from", async () => {
    expect((await status(await post({ kind: "message", message: "x" }))).status).toBe(400);
    expect(api.getWalletForToken).not.toHaveBeenCalled();
  });
});
