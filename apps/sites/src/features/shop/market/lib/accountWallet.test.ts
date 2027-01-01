// @vitest-environment jsdom
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { afterEach, describe, expect, it, vi } from "vitest";

import { askingFor, refusedBeforeWallet, wasRefusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { friendlyError } from "@shop/checkout/lib/errors";
import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI } from "@shop/market/lib/contracts";
import { NO_REVIEW, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { sendAndConfirm } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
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
/** The same, as the wallet gets it once the page said which network it is for. */
const SENDS_ON = (chainId: string) => ({ method: "eth_sendTransaction", params: [{ from: A, to: B, data: "0x", chainId }] });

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

    it("asks for a signature that is still wanted, as it came", async () => {
      const { state, wallet, say } = slow();
      const request = SIGNS(A);
      const asked = accountWallet(wallet, A).request(askingFor(request, { review: freshReview(), chainId: 137 }));
      say();
      await expect(asked).resolves.toBe(HASH);
      expect(state.asked).toHaveLength(1);
      expect(state.asked[0]).toBe(request);
    });

    it("asks for a transaction that is still wanted, naming its network", async () => {
      const { state, wallet, say } = slow();
      const request = SENDS(A);
      const asked = accountWallet(wallet, A).request(askingFor(request, { review: freshReview(), chainId: 137 }));
      say();
      await expect(asked).resolves.toBe(HASH);
      expect(state.asked).toEqual([SENDS_ON("0x89")]);
      expect(request).toEqual(SENDS(A));
    });

    it.each([["a signature", SIGNS(A)], ["a transaction", SENDS(A)]])("is asked nothing for %s whose review ended while it said its account", async (_what, request) => {
      const { state, wallet, say } = slow();
      const review = freshReview();
      const refused = accountWallet(wallet, A).request(askingFor(request, { review })).catch((e: unknown) => e);
      review.revoke();
      say();
      expect(await refused).toBeInstanceOf(ReviewEndedError);
      expect(wasRefusedBeforeWallet(await refused)).toBe(true);
      expect(state.asked).toEqual([]);
    });

    it("is asked nothing for a transaction once it moved to another network", async () => {
      const { state, wallet, say } = slow("0x1");
      const refused = accountWallet(wallet, A).request(askingFor(SENDS(A), { review: freshReview(), chainId: 137 })).catch((e: unknown) => e);
      say();
      expect(await refused).toBeInstanceOf(WrongNetworkError);
      expect(wasRefusedBeforeWallet(await refused)).toBe(true);
      expect(await refused).toMatchObject({ current: 1, required: 137 });
      expect(state.asked).toEqual([]);
    });

    it("reads the network as the check before it does: one said without 0x is that network", async () => {
      const { state, wallet, say } = slow("89");
      const asked = accountWallet(wallet, A).request(askingFor(SENDS(A), { review: freshReview(), chainId: 137 }));
      say();
      await expect(asked).resolves.toBe(HASH);
      expect(state.asked).toEqual([SENDS_ON("0x89")]);
    });

    it.each([["it fails", new Error("disconnected")], ["it says nothing", ""], ["it says null", null], ["it says zero", "0x0"]])("is asked nothing for a transaction when it doesn't say its network: %s", async (_what, chain) => {
      const { state, wallet, say } = slow(chain);
      const refused = accountWallet(wallet, A).request(askingFor(SENDS(A), { review: freshReview(), chainId: 137 })).catch((e: unknown) => e);
      say();
      expect(await refused).toMatchObject({ name: "WalletUnreadError" });
      expect(state.asked).toEqual([]);
    });

    it.each(["eth_accounts", "eth_chainId"])("is asked nothing for a transaction when it throws at the call itself: %s", async (method) => {
      const { state, wallet } = walletOn([A]);
      const answer = wallet.request;
      wallet.request = (args) => {
        if (args.method === method) throw new Error("disconnected");
        return args.method === "eth_chainId" ? Promise.resolve("0x89") : answer(args);
      };
      const refused = await accountWallet(wallet, A).request(askingFor(SENDS(A), { review: freshReview(), chainId: 137 })).catch((e: unknown) => e);
      expect(refused).toMatchObject({ name: "WalletUnreadError" });
      expect(wasRefusedBeforeWallet(refused)).toBe(true);
      expect(state.asked).toEqual([]);
    });

    describe("and moves between its two answers", () => {
      type Move = { accounts?: string[]; chain?: string };
      /**
       * A wallet on A and Polygon that makes one `move` once it has answered `first`, while its other answer is still to come,
       * at its `nth` reading of both. `says`: it has events, and says that it moved; without, it moves in silence. `turnsDown`:
       * what it answers to a transaction for another network or from another account than it is on, as MetaMask does.
       */
      function moving(first: "eth_accounts" | "eth_chainId", move: Move | ((reading: number) => Move), { nth = 1, says = true, every = false, turnsDown }: { nth?: number; says?: boolean; every?: boolean; turnsDown?: () => Error } = {}) {
        const state = { accounts: [A], chain: "0x89", readings: 0, asked: [] as object[] };
        const heard = new Map<string, Set<(value: unknown) => void>>([["accountsChanged", new Set()], ["chainChanged", new Set()]]);
        const say = (event: string, value: unknown) => heard.get(event)!.forEach((listener) => listener(value));
        const answer = (method: string) => (method === "eth_accounts" ? [...state.accounts] : state.chain);
        let moved = Promise.resolve();
        const request: Eip1193Provider["request"] = async (args) => {
          const { method } = args;
          if (method !== "eth_accounts" && method !== "eth_chainId") {
            const { from, chainId } = args.params![0] as { from: string; chainId?: string };
            if (turnsDown && (chainId !== state.chain || !state.accounts.includes(from))) throw turnsDown();
            state.asked.push(args);
            return HASH;
          }
          if (method === "eth_accounts") {
            state.readings++;
            let done!: () => void;
            moved = new Promise((resolve) => { done = resolve; });
            const reading = state.readings;
            setTimeout(() => {
              if (every || reading === nth) {
                const next = typeof move === "function" ? move(reading) : move;
                if (next.accounts) state.accounts = next.accounts;
                if (next.chain) state.chain = next.chain;
                if (says && next.accounts) say("accountsChanged", next.accounts);
                if (says && next.chain) say("chainChanged", next.chain);
              }
              done();
            });
          }
          if (method === first) return answer(method);
          await Promise.resolve();
          await moved;
          return answer(method);
        };
        const events = {
          on: (event: string, listener: (value: unknown) => void) => void heard.get(event)!.add(listener),
          removeListener: (event: string, listener: (value: unknown) => void) => void heard.get(event)!.delete(listener),
        };
        return { state, heard, wallet: { request, ...(says ? events : {}) } as Eip1193Provider };
      }
      const send = (wallet: Eip1193Provider) => accountWallet(wallet, A).request(askingFor(SENDS(A), { review: freshReview(), chainId: 137 })).catch((e: unknown) => e);

      it.each([["says so", true], ["doesn't say so", false]])("is asked nothing once it is on another network, when it %s", async (_what, says) => {
        const { state, wallet } = moving("eth_chainId", { chain: "0x1" }, { says });
        expect(await send(wallet)).toMatchObject({ name: "WrongNetworkError", current: 1, required: 137 });
        expect(state.asked).toEqual([]);
      });

      it.each([["says so", true], ["doesn't say so", false]])("is asked nothing once it is on another account, when it %s", async (_what, says) => {
        const { state, wallet } = moving("eth_accounts", { accounts: [B] }, { says });
        expect(await send(wallet)).toBeInstanceOf(WalletAccountChangedError);
        expect(state.asked).toEqual([]);
      });

      it.each<[string, "eth_accounts" | "eth_chainId", Move, string]>([
        ["network", "eth_chainId", { chain: "0x1" }, "WrongNetworkError"],
        ["account", "eth_accounts", { accounts: [B] }, "WalletAccountChangedError"],
      ])("is asked nothing when it says that it is on another %s at the last reading", async (_what, first, move, name) => {
        const { state, wallet } = moving(first, move, { nth: 2 });
        expect(await send(wallet)).toMatchObject({ name });
        expect(state.asked).toEqual([]);
      });

      describe("in silence, after its last answer", () => {
        const LAST = { nth: 2, says: false };
        const failing = (code: number) => () => Object.assign(new Error("Invalid transaction params"), { code });

        it("sends nothing on another network, which it compares with the transaction's", async () => {
          const { state, wallet } = moving("eth_chainId", { chain: "0x1" }, { ...LAST, turnsDown: failing(-32602) });
          const refused = await send(wallet);
          expect(refused).toMatchObject({ name: "WrongNetworkError", current: 1, required: 137 });
          expect(wasRefusedBeforeWallet(refused)).toBe(true);
          expect(state.asked).toEqual([]);
        });

        it("sends nothing from another account, which it compares with the transaction's", async () => {
          const { state, wallet } = moving("eth_accounts", { accounts: [B] }, { ...LAST, turnsDown: failing(4100) });
          expect(walletRefused(await send(wallet))).toBe(true);
          expect(state.asked).toEqual([]);
        });

        it.each<[string, "eth_accounts" | "eth_chainId", Move]>([["network", "eth_chainId", { chain: "0x1" }], ["account", "eth_accounts", { accounts: [B] }]])(
          "is still told whose transaction it is and for which network, when it compares neither: another %s",
          async (_what, first, move) => {
            const { state, wallet } = moving(first, move, LAST);
            expect(await send(wallet)).toBe(HASH);
            expect(state.asked).toEqual([SENDS_ON("0x89")]);
          },
        );

        it.each([["another answer than that its parameters are wrong", -32603, "0x1"], ["that, but it is on the right network", -32602, "0x89"]])("goes on with the wallet's own error when it gives %s", async (_what, code, chain) => {
          const error = failing(code)();
          const { wallet } = moving("eth_chainId", { chain: "0x1" }, { ...LAST, turnsDown: () => error });
          const read = wallet.request;
          wallet.request = (args) => read(args).catch((e: unknown) => {
            wallet.request = async () => chain;
            throw e;
          });
          const refused = await send(wallet);
          expect(refused).toBe(error);
          expect(wasRefusedBeforeWallet(refused)).toBe(false);
        });

        it("goes on with the wallet's own error when it then doesn't say its network", async () => {
          const error = failing(-32602)();
          const { wallet } = moving("eth_chainId", { chain: "0x1" }, { ...LAST, turnsDown: () => error });
          const read = wallet.request;
          wallet.request = (args) => read(args).catch((e: unknown) => {
            wallet.request = () => { throw new Error("disconnected"); };
            throw e;
          });
          expect(await send(wallet)).toBe(error);
        });
      });

      it("is read again, and asked, once it is back", async () => {
        const { state, wallet } = moving("eth_chainId", (reading) => (reading === 1 ? { chain: "0x1" } : { chain: "0x89" }), { every: true });
        // It leaves at the first reading and is back at the second, where its network was read before it came back.
        expect(await send(wallet)).toMatchObject({ name: "WrongNetworkError" });
        expect(await send(wallet)).toBe(HASH);
        expect(state.asked).toHaveLength(1);
      });

      it("is asked nothing while it keeps moving", async () => {
        const { state, heard, wallet } = moving("eth_chainId", {}, { every: true });
        const read = wallet.request;
        // Another network said during every reading, though each answer is the right one.
        wallet.request = async (args) => {
          const answer = await read(args);
          if (args.method === "eth_accounts") heard.get("chainChanged")!.forEach((listener) => listener("0x1"));
          return answer;
        };
        expect(await send(wallet)).toMatchObject({ name: "WalletUnreadError" });
        expect(state.asked).toEqual([]);
        expect(state.readings).toBe(5);
      });

      it("is asked when what it says is where it already was, and is listened to only meanwhile", async () => {
        const { state, heard, wallet } = moving("eth_chainId", { chain: "0x89", accounts: [A.toUpperCase().replace("0X", "0x")] }, { every: true });
        expect(await send(wallet)).toBe(HASH);
        expect(state.asked).toHaveLength(1);
        expect(state.readings).toBe(2);
        expect([...heard.values()].map((listeners) => listeners.size)).toEqual([0, 0]);
      });

      it("is asked as any other when it refuses a listener", async () => {
        const { state, wallet } = moving("eth_chainId", {});
        wallet.on = () => { throw new Error("revoked"); };
        wallet.removeListener = () => { throw new Error("revoked"); };
        expect(await send(wallet)).toBe(HASH);
        expect(state.asked).toHaveLength(1);
      });

      it("is heard no more on the network when it refuses to stop telling its account", async () => {
        const { heard, wallet } = moving("eth_chainId", {});
        const stop = wallet.removeListener!;
        wallet.removeListener = (event, listener) => {
          if (event === "accountsChanged") throw new Error("revoked");
          return stop(event, listener);
        };
        expect(await send(wallet)).toBe(HASH);
        expect(heard.get("chainChanged")!.size).toBe(0);
      });

      it("is asked nothing for a signature when it says that it left the account as it answered", async () => {
        const { state, wallet } = walletOn([A]);
        const answer = wallet.request;
        let listener: ((accounts: unknown) => void) | undefined;
        Object.assign(wallet, { on: (event: string, l: (accounts: unknown) => void) => void (event === "accountsChanged" && (listener = l)), removeListener: () => {} });
        wallet.request = async (args) => {
          const answered = await answer(args);
          if (args.method === "eth_accounts" && state.accounts !== undefined && (state.accounts as string[])[0] === A) {
            state.accounts = [B];
            listener?.([B]);
          }
          return answered;
        };
        await expect(accountWallet(wallet, A).request(askingFor(SIGNS(A), { review: freshReview() }))).rejects.toBeInstanceOf(WalletAccountChangedError);
        expect(state.asked).toEqual([]);
      });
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
    const review = freshReview();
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

  it.each<(typeof asks)[number]>([
    ...asks.slice(0, 2),
    ["a transaction from the checkout", (provider, review) => sendAndConfirm({ provider, reader: { getReceipt: () => Promise.resolve(null) } as never, chainId: 137, from: A, to: B, data: "0x", review, wait: { timeoutMs: 0 } })],
  ])("is told which network it is for: %s", async (_what, ask) => {
    const { state, wallet } = walletOn([A]);
    const answer = wallet.request;
    wallet.request = async (args) => (args.method === "eth_chainId" ? "0x89" : answer(args));
    await ask(accountWallet(wallet, A), freshReview()).catch(() => {});
    const sent = state.asked.filter(({ method }) => method === "eth_sendTransaction");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params![0]).toMatchObject({ from: A, to: B, chainId: "0x89" });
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
    await expect(ask(provider, freshReview())).rejects.toMatchObject({ name: "WrongNetworkError", current: 1, required: 137 });
    expect(state.asked).toEqual([]);
  });
});

describe("what a page says of a request that never reached the wallet", () => {
  it("is refused only when the page says so, not when the wallet's own error shares its name", () => {
    expect(walletRefused(refusedBeforeWallet(new WrongNetworkError(1, 137)))).toBe(true);
    expect(walletRefused(new WrongNetworkError(1, 137))).toBe(false);
    expect(walletRefused(Object.assign(new Error("no"), { name: "RefusedBeforeWallet" }))).toBe(false);
  });

  it.each([["on another account", [B], WALLET_ON_ANOTHER_ACCOUNT], ["locked", [], "Your wallet did not allow this request. Unlock it, reconnect this site and try again."]])("nothing went out: %s", async (_what, accounts, text) => {
    const { wallet } = walletOn(accounts);
    const refused = await guardStep(accountWallet(wallet, A), ({ provider }) => provider.request(SENDS(A))).catch((e: unknown) => e);
    expect(refused).not.toBeInstanceOf(OutcomeUnknownError);
    expect(walletRefused(refused)).toBe(true);
    expect(friendlyError(refused, "fallback")).toBe(text);
    expect((refused as Error).message).toBe(text);
  });

  it("nothing went out, whatever the step makes of the refusal, though a send the wallet got may have", async () => {
    const review = freshReview();
    review.revoke();
    const { wallet } = walletOn([A]);
    const guarded = accountWallet(wallet, A);
    const expired = new Error("The offer expired.");
    const refused = (provider: Eip1193Provider) => provider.request(askingFor(SENDS(A), { review })).catch(() => Promise.reject(expired));
    await expect(guardStep(guarded, ({ provider }) => refused(provider))).rejects.toBe(expired);
    await expect(guardStep(guarded, async ({ provider }) => { await provider.request(SENDS(A)); return refused(provider); })).rejects.toBeInstanceOf(OutcomeUnknownError);
    const lost = accountWallet({ request: async (args) => (args.method === "eth_accounts" ? [A] : Promise.reject(new Error("disconnected"))) } as Eip1193Provider, A);
    await expect(guardStep(lost, async ({ provider }) => { await provider.request(SENDS(A)).catch(() => {}); return refused(provider); })).rejects.toBeInstanceOf(OutcomeUnknownError);
  });
});

describe("a wallet read right before a call", () => {
  const asked = (answers: Partial<Record<string, () => unknown>>, readTimeoutMs?: number, tellsUnread = true) => {
    const sent: string[] = [];
    const provider = { request: async ({ method }: { method: string }) => (sent.push(method), answers[method] ? answers[method]!() : method === "eth_chainId" ? "0x89" : [A]) } as unknown as Eip1193Provider;
    const review = freshReview();
    return { sent, call: () => sendCall(provider, { chainId: 137, to: B, abi: ERC20_ABI, functionName: "approve", args: [B, 1n], review, readTimeoutMs, tellsUnread }) };
  };
  const never = () => new Promise(() => {});
  const gone = () => Promise.reject(Object.assign(new Error("Disconnected."), { code: 4900 }));

  it.each<[string, Partial<Record<string, () => unknown>>, number | undefined, object]>([
    ["is locked", { eth_accounts: () => [] }, undefined, { message: "Connect your wallet to continue.", code: 4100 }],
    ["doesn't answer in time", { eth_chainId: never }, 10, { name: "ReadTimeoutError" }],
    ["is on another network", { eth_chainId: () => "0x1" }, undefined, { name: "WrongNetworkError", current: 1, required: 137 }],
    ["disconnected before it said its network", { eth_chainId: gone }, undefined, { name: "WalletUnreadError", code: 4100 }],
    ["disconnected before it said its account", { eth_accounts: gone }, undefined, { name: "WalletUnreadError", code: 4100 }],
    ["names no network that can be read", { eth_chainId: () => null }, undefined, { name: "WalletUnreadError", code: 4100 }],
    ["declined to say its network", { eth_chainId: () => Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })) }, undefined, { message: "User rejected the request.", code: 4001 }],
  ])("says so, and is asked for nothing, when it %s", async (_, answers, readTimeoutMs, error) => {
    const { sent, call } = asked(answers, readTimeoutMs);
    await expect(call()).rejects.toMatchObject(error);
    expect(sent).not.toContain("eth_sendTransaction");
  });

  it.each(["eth_chainId", "eth_accounts"])("keeps the wallet's own failure of %s for a caller that doesn't ask for more", async (method) => {
    const { sent, call } = asked({ [method]: gone }, undefined, false);
    await expect(call()).rejects.toMatchObject({ message: "Disconnected.", code: 4900 });
    expect(sent).not.toContain("eth_sendTransaction");
  });

  it("is told what the wallet answered once it had the call", async () => {
    const { sent, call } = asked({ eth_sendTransaction: gone });
    await expect(call()).rejects.toMatchObject({ message: "Disconnected.", code: 4900 });
    expect(sent.at(-1)).toBe("eth_sendTransaction");
  });
});
