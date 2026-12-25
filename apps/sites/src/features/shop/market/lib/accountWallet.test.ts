// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { askingFor, isWrongNetworkError, RefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import { friendlyError } from "@shop/checkout/lib/errors";
import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI } from "@shop/market/lib/contracts";
import { NO_REVIEW, reviewAttempt, type ReviewToken } from "@shop/model/review";
import { sendTransaction } from "@dcl/one-ui/apps/shop/land/evm";

import type { Eip1193Provider } from "@/data/lib/auth/wallet";
import { accountWallet } from "./accountWallet";
import { guardStep, OutcomeUnknownError } from "../purchase/outcome";
import { signRental } from "../../land/rentals";
import { sendCall, signTypedData, WALLET_ON_ANOTHER_ACCOUNT, WalletAccountChangedError, walletRefused } from "./tx";

const A = `0x${"ab".repeat(20)}`;
const B = `0x${"cd".repeat(20)}`;
const HASH = `0x${"1".padStart(64, "0")}`;

const SIGNS = (account: string) => ({ method: "eth_signTypedData_v4", params: [account, "{}"] });
const SENDS = (account: string) => ({ method: "eth_sendTransaction", params: [{ from: account, to: B, data: "0x" }] });

/** A wallet on `accounts`, that says what it was asked besides them. */
function walletOn(accounts: unknown) {
  const state = { accounts, asked: [] as { method: string; params?: unknown[] }[] };
  const request = vi.fn<Eip1193Provider["request"]>(async (args) => {
    if (args.method === "eth_accounts" || args.method === "eth_requestAccounts") {
      if (state.accounts instanceof Error) throw state.accounts;
      return state.accounts;
    }
    state.asked.push(args);
    return HASH;
  });
  return { state, wallet: { request } as Eip1193Provider };
}

afterEach(() => vi.useRealTimers());

describe("the browser wallet of the signed-in account", () => {
  it.each([["signs", SIGNS(A)], ["sends", SENDS(A)], ["signs, spelled in capitals", SIGNS(A.toUpperCase().replace("0X", "0x"))]])("%s what it is asked, as it came", async (_what, request) => {
    const { state, wallet } = walletOn([A.toUpperCase().replace("0X", "0x")]);
    await expect(accountWallet(wallet, A).request(request)).resolves.toBe(HASH);
    expect(state.asked).toEqual([request]);
  });

  it.each([
    ["a signature for the signed-in account", SIGNS(A)],
    ["a transaction of the signed-in account", SENDS(A)],
    ["a signature for the account it is on", SIGNS(B)],
    ["a transaction of the account it is on", SENDS(B)],
  ])("is asked nothing while it is on another account: %s", async (_what, request) => {
    const { state, wallet } = walletOn([B, A]);
    await expect(accountWallet(wallet, A).request(request)).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(state.asked).toEqual([]);
  });

  it.each([
    ["a signature for another account", SIGNS(B)],
    ["a transaction of another account", SENDS(B)],
    ["a transaction that names no account", { method: "eth_sendTransaction", params: [{ to: B }] }],
    ["a request with nothing in it", { method: "eth_signTypedData_v4" }],
    ["a kind of signature the Shop doesn't use", { method: "personal_sign", params: ["0x00", A] }],
    ["an older kind of typed data", { method: "eth_signTypedData_v3", params: [A, "{}"] }],
    ["several calls at once", { method: "wallet_sendCalls", params: [{ from: A }] }],
  ])("is not asked for %s, though it is on the signed-in one", async (_what, request) => {
    const { state, wallet } = walletOn([A]);
    await expect(accountWallet(wallet, A).request(request)).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(state.asked).toEqual([]);
  });

  it("reads its account again for each request: one that moved in between signs only the first", async () => {
    const { state, wallet } = walletOn([A]);
    const guarded = accountWallet(wallet, A);
    await guarded.request(SIGNS(A));
    state.accounts = [B];
    await expect(guarded.request(SENDS(A))).rejects.toBeInstanceOf(WalletAccountChangedError);
    state.accounts = [A];
    await guarded.request(SENDS(A));
    expect(state.asked).toEqual([SIGNS(A), SENDS(A)]);
  });

  it.each([["is locked", []], ["fails", new Error("disconnected")], ["answers something else", "0x"]])("is asked nothing when it %s instead of saying its account", async (_what, accounts) => {
    const { state, wallet } = walletOn(accounts);
    const refused = await accountWallet(wallet, A).request(SENDS(A)).catch((e: unknown) => e);
    expect(state.asked).toEqual([]);
    expect(refused).toMatchObject({ name: "WalletUnreadError", code: 4100 });
    expect(friendlyError(refused, "fallback")).toBe("Your wallet did not allow this request. Unlock it, reconnect this site and try again.");
  });

  it("is asked nothing when it never says its account", async () => {
    vi.useFakeTimers();
    const { state, wallet } = walletOn(new Promise(() => {}));
    const refused = expect(accountWallet(wallet, A).request(SENDS(A))).rejects.toMatchObject({ name: "WalletUnreadError" });
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;
    expect(state.asked).toEqual([]);
  });

  describe("when it was told what the request is for", () => {
    /** A wallet on A and `chain`, which says its account only once `say` is called. */
    function slow(chain: unknown = "0x89") {
      let say!: () => void;
      const accounts = new Promise((resolve) => { say = () => resolve([A]); });
      const { state, wallet } = walletOn(accounts);
      const answer = wallet.request;
      wallet.request = async (args) => {
        if (args.method !== "eth_chainId") return answer(args);
        if (chain instanceof Error) throw chain;
        return chain;
      };
      return { state, wallet, say };
    }

    it.each([["a signature", SIGNS(A)], ["a transaction", SENDS(A)]])("asks for %s that is still wanted, as it came", async (_what, request) => {
      const { state, wallet, say } = slow();
      const asked = accountWallet(wallet, A).request(askingFor(request, { review: reviewAttempt(), chainId: 137 }));
      say();
      await expect(asked).resolves.toBe(HASH);
      expect(state.asked).toEqual([request]);
      expect(state.asked[0]).toBe(request);
    });

    it.each([["a signature", SIGNS(A)], ["a transaction", SENDS(A)]])("is asked nothing for %s whose review ended while it said its account", async (_what, request) => {
      const { state, wallet, say } = slow();
      const review = reviewAttempt();
      const refused = accountWallet(wallet, A).request(askingFor(request, { review })).catch((e: unknown) => e);
      review.revoke();
      say();
      expect(await refused).toBeInstanceOf(RefusedBeforeWallet);
      expect(await refused).toMatchObject({ name: "ReviewEndedError" });
      expect(state.asked).toEqual([]);
    });

    it("is asked nothing for a transaction once it moved to another network", async () => {
      const { state, wallet, say } = slow("0x1");
      const refused = accountWallet(wallet, A).request(askingFor(SENDS(A), { review: reviewAttempt(), chainId: 137 })).catch((e: unknown) => e);
      say();
      expect(await refused).toBeInstanceOf(RefusedBeforeWallet);
      expect(isWrongNetworkError(await refused)).toBe(true);
      expect(await refused).toMatchObject({ current: 1, required: 137 });
      expect(state.asked).toEqual([]);
    });

    it("is asked nothing for a transaction when it doesn't say its network", async () => {
      const { state, wallet, say } = slow(new Error("disconnected"));
      const refused = accountWallet(wallet, A).request(askingFor(SENDS(A), { review: reviewAttempt(), chainId: 137 })).catch((e: unknown) => e);
      say();
      expect(await refused).toMatchObject({ name: "WalletUnreadError" });
      expect(state.asked).toEqual([]);
    });

    it("says first that it is on another account", async () => {
      const { wallet } = walletOn([B]);
      await expect(accountWallet(wallet, A).request(askingFor(SENDS(A), { review: NO_REVIEW }))).rejects.toBeInstanceOf(WalletAccountChangedError);
    });
  });

  it("answers everything else as it is, on any account", async () => {
    const { state, wallet } = walletOn([B]);
    const guarded = accountWallet(wallet, A);
    await expect(guarded.request({ method: "eth_accounts" })).resolves.toEqual([B]);
    const others = [{ method: "eth_chainId" }, { method: "eth_call", params: [{ to: B }, "latest"] }, { method: "wallet_switchEthereumChain", params: [{ chainId: "0x89" }] }];
    for (const request of others) await guarded.request(request);
    expect(state.asked).toEqual(others);
  });

  it("is the same one for the same account, and another for another", () => {
    const { wallet } = walletOn([A]);
    expect(accountWallet(wallet, A)).toBe(accountWallet(wallet, A.toUpperCase().replace("0X", "0x")));
    expect(accountWallet(wallet, B)).not.toBe(accountWallet(wallet, A));
  });

  it("passes its events on, and has none when the wallet has none", () => {
    const listeners = new Set<unknown>();
    const wallet = {
      request: async () => null,
      on(_event: string, listener: unknown) {
        expect(this).toBe(wallet);
        listeners.add(listener);
      },
      removeListener(_event: string, listener: unknown) {
        listeners.delete(listener);
      },
    };
    const guarded = accountWallet(wallet as Eip1193Provider, A);
    const heard = () => {};
    guarded.on?.("accountsChanged", heard);
    expect([...listeners]).toEqual([heard]);
    guarded.removeListener?.("accountsChanged", heard);
    expect(listeners.size).toBe(0);
    expect(accountWallet(walletOn([A]).wallet, A).on).toBeUndefined();
  });
});

describe("each thing the web Shop asks a wallet", () => {
  const LAND = landNetwork(1).land;
  const asks: [string, (provider: Eip1193Provider, review: ReviewToken) => Promise<unknown>][] = [
    ["a contract call", (provider, review) => sendCall(provider, { chainId: 137, to: B, abi: ERC20_ABI, functionName: "approve", args: [B, 1n], review })],
    ["a transaction from LAND's pages", (provider, review) => sendTransaction(provider, { chainId: 137, from: A, to: B, data: "0x", review })],
    ["a signed trade", (provider, review) => signTypedData(provider, A, { domain: {}, types: {}, primaryType: "Trade", message: {} }, review)],
    ["a rental listing", (provider, review) => signRental({ provider, account: A, asset: { contractAddress: LAND, tokenId: "1", chainId: 1 }, periods: [], expiresAt: 0, nonces: ["0", "0", "0"], review })],
  ];

  it.each(asks)("isn't asked once its review ended while the wallet said its account: %s", async (_what, ask) => {
    const review = reviewAttempt();
    const { state, wallet } = walletOn([A]);
    const answer = wallet.request;
    // Whoever asks finds it live; it ends during the read that the guard makes after them.
    let guarding = false;
    wallet.request = async (args) => {
      if (args.method === "eth_chainId") return "0x89";
      if (guarding && args.method === "eth_accounts") review.revoke();
      return answer(args);
    };
    const guarded = accountWallet(wallet, A);
    const provider: Eip1193Provider = {
      request: (args) => {
        guarding = /^eth_s/.test(args.method);
        return guarded.request(args);
      },
    };
    await expect(ask(provider, review)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(state.asked).toEqual([]);
  });

  it.each(asks.slice(0, 2))("isn't asked on another network than the one it is for: %s", async (_what, ask) => {
    const { state, wallet } = walletOn([A]);
    const answer = wallet.request;
    let chain = "0x89";
    wallet.request = async (args) => (args.method === "eth_chainId" ? chain : answer(args));
    const guarded = accountWallet(wallet, A);
    const provider: Eip1193Provider = {
      request: (args) => {
        if (args.method === "eth_sendTransaction") chain = "0x1";
        return guarded.request(args);
      },
    };
    await expect(ask(provider, reviewAttempt())).rejects.toMatchObject({ name: "WrongNetworkError", current: 1, required: 137 });
    expect(state.asked).toEqual([]);
  });
});

describe("what a page says of a request that never reached the wallet", () => {
  it.each([["on another account", [B], WALLET_ON_ANOTHER_ACCOUNT], ["locked", [], "Your wallet did not allow this request. Unlock it, reconnect this site and try again."]])("nothing went out: %s", async (_what, accounts, text) => {
    const { wallet } = walletOn(accounts);
    const refused = await guardStep(accountWallet(wallet, A), ({ provider }) => provider.request(SENDS(A))).catch((e: unknown) => e);
    expect(refused).not.toBeInstanceOf(OutcomeUnknownError);
    expect(walletRefused(refused)).toBe(true);
    expect(friendlyError(refused, "fallback")).toBe(text);
    expect((refused as Error).message).toBe(text);
  });
});
