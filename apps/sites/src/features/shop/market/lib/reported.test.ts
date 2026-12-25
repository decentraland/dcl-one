import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { friendlyError } from "@shop/checkout/lib/errors";
import { ERC20_ABI, LEGACY_MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { reviewAttempt } from "@shop/model/review";
import { ReportedTokenError } from "./reported";
import { sendCall } from "./tx";

const LAND = "0x00000000000000000000000000000000000000aa";
const VENUE = "0x00000000000000000000000000000000000000bb";
const ACCOUNT = "0x00000000000000000000000000000000000000cc";
const HASH = `0x${"12".repeat(32)}`;
const answer = vi.fn();

const sends = vi.fn();
const wallet = { chainId: "0x1", account: ACCOUNT };
const provider = {
  request: async ({ method }: { method: string }) => {
    if (method === "eth_chainId") return wallet.chainId;
    if (method === "eth_accounts") return [wallet.account];
    if (method === "eth_sendTransaction") return sends(), HASH;
    return null;
  },
};
const buy = () => sendCall(provider as never, { chainId: 1 as never, to: VENUE, abi: LEGACY_MARKETPLACE_ABI, functionName: "executeOrder", args: [LAND, 7n, 1n], account: ACCOUNT, review: reviewAttempt() as never });

beforeEach(() => {
  Object.assign(wallet, { chainId: "0x1", account: ACCOUNT });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  setShopClient({ market: { reportedToken: answer } } as unknown as ShopClient);
});
afterEach(() => {
  setShopClient(null);
  vi.unstubAllGlobals();
  answer.mockReset();
  sends.mockReset();
});

describe("a sale sent from a wallet", () => {
  it("of a token reported as stolen never reaches the wallet, and says why", async () => {
    answer.mockResolvedValue({ ok: true, data: { reported: true } });
    const error = await buy().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReportedTokenError);
    expect(friendlyError(error, "x")).toBe("This item was reported as stolen, so this can't be completed.");
    expect(answer).toHaveBeenCalledWith({ chainId: 1, contractAddress: LAND, tokenId: "7" });
    expect(sends).not.toHaveBeenCalled();
  });

  it.each([
    ["isn't reported", () => answer.mockResolvedValue({ ok: true, data: { reported: false } })],
    ["can't be told", () => answer.mockResolvedValue({ ok: true, data: { reported: null } })],
    ["the node doesn't answer for", () => answer.mockRejectedValue(new Error("down"))],
  ])("goes on for a token that %s", async (_, given) => {
    given();
    expect(await buy()).toBe(HASH);
    expect(sends).toHaveBeenCalledOnce();
  });

  it.each([
    ["network", { chainId: "0x89" }, "WrongNetworkError"],
    ["account", { account: VENUE }, "WalletAccountChangedError"],
  ])("isn't asked of a wallet that moved to another %s while the node answered", async (_, moved, name) => {
    answer.mockImplementation(async () => (Object.assign(wallet, moved), { ok: true, data: { reported: false } }));
    await expect(buy()).rejects.toMatchObject({ name });
    expect(sends).not.toHaveBeenCalled();
  });

  it("asks nothing for a call that sells nothing", async () => {
    await sendCall(provider as never, { chainId: 1 as never, to: LAND, abi: ERC20_ABI, functionName: "approve", args: [VENUE, 1n], review: reviewAttempt() as never });
    expect(answer).not.toHaveBeenCalled();
  });
});
