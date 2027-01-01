// @vitest-environment jsdom
// The shared MANA approval path's amounts: a grant is in full unless an exact amount is named (the CreditsManager a
// credits + MANA split pays through), a revoke is always zero, and an exact amount is only ever a positive allowance.

import { subjectOf } from "@shop/checkout/chain/attempts";
import { inTurn, openAttempts } from "../chain/attempts";
import { tryingAgain } from "../useReviewAttempts";
import type { ReviewToken } from "@shop/model/review";
import { freshReview } from "../fresh-review";
import { AttemptBusyError, AttemptOpenError, AttemptsUnreadableError, type Exit } from "@shop/checkout/chain/attempts";
import { resetAttemptsForTests } from "../chain/attempts";
import { decodeFunctionData, maxUint256, type Hex } from "viem";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ERC20_ABI } from "@shop/checkout/chain/abi";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { requireContracts } from "../chain/contracts";
import type { ChainReader } from "../chain/rpc";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { createFakeChain, createFakeLocks, createFakeRelay, createFakeWallet, relayedApproval } from "../fakes";
import { encodeExecuteMetaTransaction, GaslessUnavailableError } from "../chain/metatx";
import { NoSenderError } from "../chain/sender";
import { RefusedBeforeWallet, TxRevertedError } from "../chain/wallet";
import { refusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import {
  GrantReviewError,
  AuthorizationKind,
  AuthorizationPendingError,
  encodeAuthorizationCall,
  ensureAuthorization,
  exactAllowanceReady,
  ExactGrantUnavailableError,
  getManaSpendingAuthorization,
  GrantCancelledError,
  GrantNotInEffectError,
  GrantUncheckedError,
  GrantNotRecordedError,
  metaTxTargetFor,
  PENDING_GRANT_HOLD_MS,
  readPendingGrant,
  setAuthorization,
  type ShopAuthorization,
} from "./authorizations";

const MANAGER = requireContracts(CHAIN.POLYGON).creditsManager!.address;
const allowance = getManaSpendingAuthorization(CHAIN.POLYGON, MANAGER);
const approved = (data: Hex) => decodeFunctionData({ abi: ERC20_ABI, data }).args[1] as bigint;

describe("the MANA a grant allows", () => {
  it("a grant is in full unless an exact amount is named; a revoke is zero whatever is named", () => {
    expect(approved(encodeAuthorizationCall(allowance, true))).toBe(maxUint256);
    expect(approved(encodeAuthorizationCall(allowance, true, 13n * 10n ** 17n))).toBe(13n * 10n ** 17n);
    expect(approved(encodeAuthorizationCall(allowance, false, 13n * 10n ** 17n))).toBe(0n);
  });

  it("an exact amount is only a positive allowance, refused before anything is asked of the wallet", async () => {
    const wallet = createFakeWallet();
    const ctx = { provider: wallet, account: BOOK.buyer, walletKind: "web3" as const, reader: createFakeChain() };
    const nft: ShopAuthorization = { kind: AuthorizationKind.Approval, contractAddress: BOOK.collection, spenderAddress: MANAGER, chainId: CHAIN.POLYGON };
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: nft, active: true, amount: 1n })).rejects.toThrow(/positive MANA allowance/);
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 0n })).rejects.toThrow(/positive MANA allowance/);
    await expect(ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, exact: true })).rejects.toThrow(/positive amount/);
    await expect(ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, exact: true, requiredWei: 0n })).rejects.toThrow(/positive amount/);
    expect(wallet.requests).toEqual([]);
  });
});

describe("an exact grant that may still land", () => {
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__;
  });
  const GAP = 61n;
  const MANA = requireContracts(CHAIN.POLYGON).mana.address.toLowerCase();
  const allowanceKey = `${CHAIN.POLYGON}:${BOOK.buyer.toLowerCase()}:${MANAGER.toLowerCase()}`;
  const nonceKey = `${MANA}:${BOOK.buyer.toLowerCase()}`;
  const recordKey = `dcl-shop-exact-grant:v2:${BOOK.buyer.toLowerCase()}:${CHAIN.POLYGON}:${MANA}:${MANAGER.toLowerCase()}`;

  /**
   * A relay in `mode` whose sends the chain confirms (`relayed` says how, per post), a wallet whose sends it confirms too,
   * and one browser's Web Locks. An approve the relay answered with its hash, and that succeeds, has run: its nonce is
   * spent and the allowance is its amount. One whose answer was lost has not run yet, as far as the reads go.
   */
  function rail(mode: "ok" | "fail-after-send" | "refuse" | "down", relayed: (post: number) => "success" | "reverted" = () => "success") {
    const chain = createFakeChain();
    let posts = 0;
    const relay = createFakeRelay({
      mode,
      onRelay: (hash, body) => {
        const status = relayed(++posts);
        chain.receipts.set(hash.toLowerCase(), status);
        const approval = relayedApproval(body);
        if (status !== "success" || !approval || relay.state.mode !== "ok") return;
        chain.nonces.set(nonceKey, (chain.nonces.get(nonceKey) ?? 0n) + 1n);
        chain.allowances.set(allowanceKey, approval.amount);
      },
    });
    let n = 0;
    const wallet = createFakeWallet({
      onSend: () => {
        const hash = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
        chain.receipts.set(hash, "success");
        return hash;
      },
    });
    const ctx = {
      provider: wallet as Eip1193Provider,
      account: BOOK.buyer,
      walletKind: "web3" as const,
      reader: chain as ChainReader,
      relayerUrl: "https://node.test/transactions-api/v1",
      fetchImpl: relay.fetchImpl,
      locks: createFakeLocks() as LockManager | null,
      gasless: undefined as boolean | undefined,
    };
    const sent = () => wallet.sent.map((tx) => approved(tx.data));
    const signed = () => wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").map((r) => (JSON.parse(String(r.params![1])) as { message: { nonce: string } }).message.nonce);
    const signatures = () => signed().length;
    return { chain, relay, wallet, ctx, sent, signed, signatures };
  }
  /** A relayed approve of `amount` from the buyer, as this code records one (any signature: only its shape is checked). */
  const signedApprove = (amount: bigint) =>
    encodeExecuteMetaTransaction(metaTxTargetFor(allowance)!.metaTx, BOOK.buyer, encodeAuthorizationCall(allowance, true, amount), `0x${"11".repeat(64)}1b`);
  /** Another tab of this browser: its session storage starts empty; the local storage and the Web Locks are the same. */
  const anotherTab = () => sessionStorage.clear();
  const later = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
  /** A wallet whose first signature waits until `sign()`: a window whose approval is still in the wallet. */
  function signingLater(wallet: Eip1193Provider) {
    let sign!: () => void;
    const gate = new Promise<void>((resolve) => (sign = resolve));
    let asked = 0;
    const provider: Eip1193Provider = {
      ...wallet,
      request: async (args) => {
        if (args.method === "eth_signTypedData_v4" && ++asked === 1) await gate;
        return wallet.request(args);
      },
    };
    return { provider, sign, asked: () => asked };
  }

  describe("beside one the wallet never answered for", () => {
    /** Asked of the wallet from another page, with no word of whether it went. */
    const lost = (amount?: bigint) =>
      inTurn({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true, amount) }, "wallet", { review: freshReview(), reads: { nonce: async () => 0n, over: async () => false } }, async (turn) => void turn.open());
    /** Every press of one purchase goes with the review it was confirmed on. */
    let review: ReviewToken | undefined;
    afterEach(() => void (review = undefined));
    const grant = (ctx: ReturnType<typeof rail>["ctx"], amount?: bigint, exit?: Exit) => setAuthorization({ ...ctx, review: tryingAgain((review ??= freshReview()), exit), auth: allowance, active: true, amount });
    const stopped = async (sent: Promise<void>) => (await sent.catch((e: unknown) => e)) as AttemptOpenError;

    it.each([
      ["the same amount", GAP, false],
      ["another amount", 7n, true],
      ["no limit", undefined, true],
    ])("sends nothing until its owner chooses to, then goes through the relay once: %s", async (_case, amount, other) => {
      const { relay, ctx, signatures } = rail("ok");
      await lost(GAP);
      const { exit, routes } = await stopped(grant(ctx, amount));
      expect([exit?.other, routes, signatures(), relay.posts.length]).toEqual([other, ["wallet"], 0, 0]);
      await grant(ctx, amount, exit);
      expect([signatures(), relay.posts.length]).toEqual([1, 1]);
    });

    it("isn't chosen for another gap: the choice of one sends nothing for the other", async () => {
      const { relay, ctx, signatures } = rail("ok");
      await lost(5n);
      const { exit } = await stopped(grant(ctx, 7n));
      expect(await stopped(grant(ctx, 9n, exit))).toBeInstanceOf(AttemptOpenError);
      expect([signatures(), relay.posts.length]).toEqual([0, 0]);
    });

    it("the relay turning it down pays for nothing: only its owner's choice of that refusal, which names the fee, has the wallet send it", async () => {
      const { relay, ctx, sent } = rail("refuse");
      await lost();
      const { exit } = await stopped(grant(ctx));
      expect(exit).toMatchObject({ pays: false });
      const refused = (await grant(ctx, undefined, exit).catch((e: unknown) => e)) as GaslessUnavailableError;
      expect(refused.call?.exit).toMatchObject({ refused: true });
      expect([relay.posts.length, sent()]).toEqual([1, []]);
      // The choice that said nothing of the fee doesn't pay for it.
      await expect(grant({ ...ctx, gasless: false }, undefined, { ...refused.call!.exit!, refused: undefined, pays: false })).rejects.toBeInstanceOf(AttemptOpenError);
      expect(sent()).toEqual([]);
      await grant({ ...ctx, gasless: false }, undefined, refused.call!.exit);
      expect([relay.posts.length, sent()]).toEqual([1, [maxUint256]]);
    });

    it("an account the relay turns down before anything moves is asked for the fee, and warned again before it pays beside the earlier one", async () => {
      const { chain, relay, ctx, sent } = rail("ok");
      await lost();
      chain.code = vi.fn(async () => "0x60806040" as const);
      const refused = (await grant(ctx).catch((e: unknown) => e)) as GaslessUnavailableError;
      expect(refused).toMatchObject({ reason: "contract-account", call: { to: allowance.contractAddress } });
      const { exit } = await stopped(grant({ ...ctx, gasless: false }, undefined, refused.call!.exit));
      expect(exit).toMatchObject({ pays: true });
      expect([relay.posts.length, sent()]).toEqual([0, []]);
      await grant({ ...ctx, gasless: false }, undefined, exit);
      expect([relay.posts.length, sent()]).toEqual([0, [maxUint256]]);
    });

    it("a choice that said nothing of a fee isn't paid for either once the earlier one is found over: the relay's refusal is what it says", async () => {
      const { relay, ctx, sent } = rail("refuse");
      await lost();
      const { exit } = await stopped(grant(ctx));
      const subject = subjectOf({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true) });
      const [earlier] = openAttempts(subject);
      const fetchImpl: typeof fetch = async (...asked) => {
        localStorage.removeItem(`dcl-shop-attempt:v1:${subject}:${earlier!.id}`);
        return relay.fetchImpl(...asked);
      };
      await expect(grant({ ...ctx, fetchImpl }, undefined, exit)).rejects.toBeInstanceOf(GaslessUnavailableError);
      expect([relay.posts.length, sent(), openAttempts(subject)]).toEqual([1, [], []]);
    });

    it("a choice whose answer the relay lost is never paid for: the next press asks for the same nonce", async () => {
      const { relay, ctx, sent, signed } = rail("fail-after-send");
      await lost();
      const { exit } = await stopped(grant(ctx));
      const after = await grant(ctx, undefined, exit).catch((e: unknown) => e);
      expect(after).toMatchObject({ reason: "relayer-unreachable" });
      relay.state.mode = "ok";
      await grant(ctx, undefined, (await stopped(grant(ctx))).exit);
      expect(signed()).toEqual(["0", "0"]);
      expect(sent()).toEqual([]);
    });

    it("an exact one is the relay's alone, whatever was chosen", async () => {
      const { ctx, sent } = rail("refuse");
      await lost(GAP);
      const { exit } = await stopped(grant(ctx, GAP));
      await expect(grant(ctx, GAP, exit)).rejects.toBeInstanceOf(GaslessUnavailableError);
      await expect(grant(ctx, GAP, { ...exit!, pays: true })).rejects.toBeInstanceOf(AttemptOpenError);
      expect(sent()).toEqual([]);
      expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    });

    it("a recorded approve goes again as signed only once chosen, and keeps its record and its hold", async () => {
      const { relay, ctx, signatures } = rail("fail-after-send");
      await expect(grant(ctx, GAP)).rejects.toBeInstanceOf(AuthorizationPendingError);
      const { exit: other } = await stopped(inTurn({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true, GAP) }, "wallet", { review: freshReview(), reads: { nonce: async () => 0n, over: async () => false } }, async () => {}));
      expect(other).toMatchObject({ pays: false });
      const recorded = readPendingGrant(allowance, BOOK.buyer);
      // One more of the wallet's, left by a page of before.
      const subject = subjectOf({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true, GAP) });
      const [first] = openAttempts(subject);
      const { id, ...rest } = first!;
      localStorage.setItem(`dcl-shop-attempt:v1:${subject}:${id}-w`, JSON.stringify({ ...rest, route: "wallet", nonce: undefined }));
      relay.state.mode = "ok";
      // Within its hold nothing goes, chosen or not.
      await expect(grant(ctx, GAP)).rejects.toBeInstanceOf(AuthorizationPendingError);
      const clock = later(PENDING_GRANT_HOLD_MS + 1);
      try {
        const { exit } = await stopped(grant(ctx, GAP));
        expect(exit).toBeDefined();
        expect([relay.posts.length, readPendingGrant(allowance, BOOK.buyer)]).toEqual([1, recorded]);
        await grant(ctx, GAP, exit);
      } finally {
        clock.mockRestore();
      }
      expect(relay.posts).toHaveLength(2);
      expect(relay.posts[1]).toEqual(relay.posts[0]);
      expect(signatures()).toBe(1);
    });
  });

  it("a lost answer is recorded with the call it signed, its nonce and its amount; while it can run, a covered allowance does not retire it", async () => {
    const { chain, relay, ctx, sent } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(relay.posts).toHaveLength(1);
    const posted = (relay.posts[0] as { transactionData: { params: [string, Hex] } }).transactionData.params;
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ nonce: "0", amount: "61", to: posted[0], data: posted[1], attempt: expect.any(String) });
    // Another grant covers the allowance: the recorded approve could still land after a sale spends it, so the sale waits.
    chain.allowances.set(allowanceKey, 10n ** 21n);
    await expect(ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(false);
    expect(relay.posts).toHaveLength(1);
    expect(sent()).toEqual([]);
    // Its nonce passes (it ran, or another call took it): it can never run, so it goes, and the allowance decides.
    chain.nonces.set(nonceKey, 1n);
    await ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(true);
    expect(relay.posts).toHaveLength(1);
  });

  it("another tab after a lost answer sends nothing within the hold, then only the same signed approve again: no new signature", async () => {
    const { relay, ctx, sent, signatures } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    anotherTab();
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(relay.posts).toHaveLength(1);
    relay.state.mode = "ok";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    } finally {
      clock.mockRestore();
    }
    expect(relay.posts).toHaveLength(2);
    expect(relay.posts[1]).toEqual(relay.posts[0]);
    expect(signatures()).toBe(1);
    expect(sent()).toEqual([]);
    // Its send confirmed: the record goes.
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("a lost approve landing right after the retry reads its nonce is never sent again, nor signed at the next nonce", async () => {
    const { chain, relay, ctx, sent, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    let land = true;
    const reader: ChainReader = {
      ...chain,
      call: async (chainId, to, data) => {
        const out = await chain.call(chainId, to, data);
        if (land && data.startsWith("0x2d0335ab")) {
          land = false;
          chain.nonces.set(nonceKey, 1n);
          chain.allowances.set(allowanceKey, GAP);
        }
        return out;
      },
    };
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, reader, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    // Only the call signed at nonce 0 was ever sent; nothing at nonce 1, nothing from the wallet.
    expect(signed()).toEqual(["0"]);
    expect(relay.posts).toHaveLength(1);
    expect(sent()).toEqual([]);
    // Next try: past its nonce the record goes, and the allowance it left is enough.
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(signed()).toEqual(["0"]);
    expect(relay.posts).toHaveLength(1);
  });

  it("past its nonce a recorded approve can never run: the record goes and a new one is signed at the next nonce", async () => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    chain.nonces.set(nonceKey, 1n);
    relay.state.mode = "ok";
    // The try that finds it over asks for nothing.
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    expect(signed()).toEqual(["0", "1"]);
    expect(relay.posts).toHaveLength(2);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("the same terms resend the recorded approve; within the hold, other terms wait", async () => {
    const { relay, ctx, sent, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(signed()).toEqual(["0"]);
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n });
    } finally {
      clock.mockRestore();
    }
    expect(relay.posts).toHaveLength(2);
    expect(relay.posts[1]).toEqual(relay.posts[0]);
    expect(relayedApproval(relay.posts[1])?.amount).toBe(100n);
    expect(sent()).toEqual([]);
  });

  it("a recorded approve isn't sent again from a form that another tab made old, which is told to review again", async () => {
    const { relay, ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const recorded = readPendingGrant(allowance, BOOK.buyer);
    const review = freshReview();
    const subject = subjectOf({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true, GAP) });
    localStorage.setItem(`dcl-shop-attempt-revision:v1:${subject}`, "another-tab");
    relay.state.mode = "ok";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review, ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(GrantReviewError);
    } finally {
      clock.mockRestore();
    }
    expect(relay.posts).toHaveLength(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(recorded);
  });

  it("a lost approve of 100 never keeps a gap of 1 waiting: past the hold, an approve of 1 is signed at the very same nonce, never the 100 again", async () => {
    const { relay, ctx, sent, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n });
    } finally {
      clock.mockRestore();
    }
    // Both signed at nonce 0: whichever runs, the other never can.
    expect(signed()).toEqual(["0", "0"]);
    expect(relay.posts.map((p) => relayedApproval(p)?.amount)).toEqual([100n, 1n]);
    expect(sent()).toEqual([]);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("a replacement is recorded before it leaves: the new amount at the same nonce, under its own attempt", async () => {
    const { relay, ctx, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const replaced = readPendingGrant(allowance, BOOK.buyer)!;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      // Its answer is lost too: the replacement is what stays recorded.
      await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    expect(signed()).toEqual(["0", "0"]);
    expect(relay.posts.map((p) => relayedApproval(p)?.amount)).toEqual([100n, 1n]);
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "1", nonce: "0" });
    expect(readPendingGrant(allowance, BOOK.buyer)!.attempt).not.toBe(replaced.attempt);
  });

  it("if the replaced approve lands first, the replacement reverts, the replaced one is put back, and the next try settles it by nonce and allowance", async () => {
    // The replacement's own receipt: reverted, its nonce taken by the approve of 100 that landed first.
    const { chain, relay, ctx, signed } = rail("fail-after-send", (post) => (post === 2 ? "reverted" : "success"));
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const replaced = readPendingGrant(allowance, BOOK.buyer)!;
    relay.state.mode = "ok";
    const relayed = ctx.fetchImpl;
    let posts = 0;
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const answer = await relayed(...args);
      // The approve of 100 lands as the replacement is sent: nonce 0 is spent, and the allowance is 100.
      if (++posts === 1) {
        chain.nonces.set(nonceKey, 1n);
        chain.allowances.set(allowanceKey, 100n);
      }
      return answer;
    }) as typeof fetch;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: 1n })).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(replaced);
    // Next try: past its nonce the record goes, and the 100 it left covers the gap of 1. Nothing more is signed.
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(signed()).toEqual(["0", "0"]);
  });

  it("a replacement the relay refuses as not sent puts the replaced approve back: that one may still run", async () => {
    const { relay, ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const replaced = readPendingGrant(allowance, BOOK.buyer)!;
    relay.state.mode = "refuse";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n })).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(replaced);
    expect(await exactAllowanceReady(allowance, BOOK.buyer, 1n, ctx.reader)).toBe(false);
  });

  it("a replacement refused as not sent whose replaced approve can't be written back keeps its own record at that nonce: a reopen still waits", async () => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "refuse";
    // The replacement's record is written; the write putting the approve of 100 back in its place fails.
    const setItem = Storage.prototype.setItem;
    let writes = 0;
    const failing = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === recordKey && ++writes > 1) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n })).rejects.toThrow();
    } finally {
      clock.mockRestore();
      failing.mockRestore();
    }
    expect(writes).toBe(2);
    // The approve of 100 may still run at nonce 0: the replacement's record, at that very nonce, is what holds the sale.
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "1", nonce: "0" });
    // A reopen, with another grant covering the allowance: the sale still waits, and nothing new is signed.
    anotherTab();
    chain.allowances.set(allowanceKey, 10n ** 21n);
    expect(await exactAllowanceReady(allowance, BOOK.buyer, 1n, ctx.reader)).toBe(false);
    await expect(ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: 1n, exact: true })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(signed()).toEqual(["0", "0"]);
  });

  /** A lost approve of `lost` first (none for a first send), so that the approve of GAP is sent anew, again, or over it. */
  const SENDS = [
    ["a first send", null],
    ["a resend", GAP],
    ["a replacement", 100n],
  ] as const;
  const FOREIGN = `0x${"ab".repeat(32)}` as Hex;

  it.each(SENDS)("%s the relay answers with another transaction's hash keeps its record while its nonce can run, a covered allowance notwithstanding", async (_, lost) => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    if (lost !== null) await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: lost })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    // That hash succeeded, and another grant covers the allowance; nonce 0 is still unspent.
    const fetchImpl = (async () => {
      chain.receipts.set(FOREIGN, "success");
      chain.allowances.set(allowanceKey, 10n ** 21n);
      return new Response(JSON.stringify({ ok: true, txHash: FOREIGN }), { status: 200 });
    }) as unknown as typeof fetch;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "61", nonce: "0" });
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(false);
    // Its nonce passes with the allowance in place: now the record goes, and nothing more is signed or sent.
    const before = signed();
    chain.nonces.set(nonceKey, 1n);
    await ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(signed()).toEqual(before);
  });

  it.each(SENDS)("%s whose receipt reads before its nonce does keeps its record, then settles once the nonce read catches up", async (_, lost) => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    if (lost !== null) await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: lost })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    // The approve runs and its receipt reads, but the node the nonce is read from still answers 0.
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const answer = await relay.fetchImpl(...args);
      chain.nonces.set(nonceKey, 0n);
      return answer;
    }) as typeof fetch;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    expect(chain.allowances.get(allowanceKey)).toBe(GAP);
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "61", nonce: "0" });
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(false);
    const before = { signed: signed(), posts: relay.posts.length };
    chain.nonces.set(nonceKey, 1n);
    await ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect({ signed: signed(), posts: relay.posts.length }).toEqual(before);
  });

  it.each(SENDS)("%s whose receipt succeeds with its nonce passed but the allowance short (another call took the nonce) didn't take effect: the record goes, and the next try approves anew", async (_, lost) => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    if (lost !== null) await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: lost })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    const fetchImpl = (async () => {
      chain.receipts.set(FOREIGN, "success");
      chain.nonces.set(nonceKey, 1n);
      return new Response(JSON.stringify({ ok: true, txHash: FOREIGN }), { status: 200 });
    }) as unknown as typeof fetch;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      // Not "still confirming": nothing recorded is left to land, so trying again is what helps.
      await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(GrantNotInEffectError);
    } finally {
      clock.mockRestore();
    }
    // Nonce 0 is spent, so that approve can never run: its record goes, and the allowance says no.
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(false);
    const before = signed().length;
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    expect(signed().slice(before)).toEqual(["1"]);
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(true);
  });

  it("a grant past its nonce whose allowance can't then be read says it couldn't be checked, not that it didn't take effect", async () => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    relay.state.mode = "ok";
    let down = false;
    const reader: ChainReader = {
      ...chain,
      call: async (chainId, to, data) => {
        if (down && data.startsWith("0xdd62ed3e")) throw new Error("upstream unavailable");
        return chain.call(chainId, to, data);
      },
    };
    // That hash succeeded and nonce 0 is spent; the allowance read that follows fails.
    const fetchImpl = (async () => {
      chain.receipts.set(FOREIGN, "success");
      chain.nonces.set(nonceKey, 1n);
      down = true;
      return new Response(JSON.stringify({ ok: true, txHash: FOREIGN }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(setAuthorization({ review: freshReview(), ...ctx, reader, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(GrantUncheckedError);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    // Read again, it is short: a new approve is signed at the next nonce.
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    expect(signed()).toEqual(["0", "1"]);
  });

  it("a successful receipt whose nonce can't be read keeps its record: no answer is no proof", async () => {
    const { chain, relay, ctx } = rail("fail-after-send");
    relay.state.mode = "ok";
    let down = false;
    const reader: ChainReader = {
      ...chain,
      call: async (chainId, to, data) => {
        if (down && data.startsWith("0x2d0335ab")) throw new Error("upstream unavailable");
        return chain.call(chainId, to, data);
      },
    };
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const answer = await relay.fetchImpl(...args);
      down = true;
      return answer;
    }) as typeof fetch;
    await expect(setAuthorization({ review: freshReview(), ...ctx, reader, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "61", nonce: "0" });
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, reader)).toBe(false);
    down = false;
    await ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it.each(SENDS)("%s the relay answers with another transaction's REVERTED hash keeps its record while its nonce can run: a reopen still waits", async (_, lost) => {
    const { chain, relay, ctx } = rail("fail-after-send");
    if (lost !== null) await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: lost })).rejects.toBeInstanceOf(AuthorizationPendingError);
    relay.state.mode = "ok";
    // That hash reverted, another grant covers the allowance, and nonce 0 is unspent: the signed approve may still run.
    const fetchImpl = (async () => {
      chain.receipts.set(FOREIGN, "reverted");
      chain.allowances.set(allowanceKey, 10n ** 21n);
      return new Response(JSON.stringify({ ok: true, txHash: FOREIGN }), { status: 200 });
    }) as unknown as typeof fetch;
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    expect(readPendingGrant(allowance, BOOK.buyer)).toMatchObject({ amount: "61", nonce: "0" });
    // A reopen: the sale still waits on it, and nothing new is signed.
    anotherTab();
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(false);
    await expect(ensureAuthorization({ review: freshReview(), ...ctx, auth: allowance, requiredWei: GAP, exact: true })).rejects.toBeInstanceOf(AuthorizationPendingError);
  });

  it("control: a first send the relay refused and marked as not sent leaves no record: an allowance another grant covers is ready", async () => {
    const { chain, relay, ctx } = rail("refuse");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toThrow();
    expect(relay.posts).toHaveLength(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    chain.allowances.set(allowanceKey, 10n ** 21n);
    expect(await exactAllowanceReady(allowance, BOOK.buyer, GAP, ctx.reader)).toBe(true);
  });

  it("a refused resend leaves no request of its own: only the first and the one whose answer was lost stay open", async () => {
    const { relay, ctx } = rail("fail-after-send");
    const open = () => openAttempts(subjectOf({ chainId: allowance.chainId, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true, GAP) }));
    /** Each press past the hold of the one before, so that it goes again. */
    let presses = 0;
    const ask = async () => {
      const clock = later(presses++ * (PENDING_GRANT_HOLD_MS + 1));
      await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP }).finally(() => clock.mockRestore());
    };
    await expect(ask()).rejects.toBeInstanceOf(AuthorizationPendingError);
    const [first] = open();
    relay.state.mode = "refuse";
    for (let resend = 0; resend < 2; resend++) await expect(ask()).rejects.toThrow();
    expect(relay.posts).toHaveLength(3);
    expect(open()).toEqual([first]);
    relay.state.mode = "fail-after-send";
    await expect(ask()).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(relay.posts).toHaveLength(4);
    expect(open()).toHaveLength(2);
    expect(open()).toContainEqual(first);
  });

  it("control: its own hash reverted with its nonce passed (another call took it) lets the record go: that approve can never run", async () => {
    const { chain, relay, ctx } = rail("fail-after-send", () => "reverted");
    relay.state.mode = "ok";
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const answer = await relay.fetchImpl(...args);
      chain.nonces.set(nonceKey, 1n);
      return answer;
    }) as typeof fetch;
    await expect(setAuthorization({ review: freshReview(), ...ctx, fetchImpl, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(TxRevertedError);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("a replacement is signed only at the replaced approve's own nonce: one that moves before the signature asks the wallet nothing", async () => {
    const { chain, relay, ctx, signed } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const replaced = readPendingGrant(allowance, BOOK.buyer)!;
    relay.state.mode = "ok";
    // The approve of 100 lands between the read that finds it open and the one a replacement would be signed at.
    let reads = 0;
    const reader: ChainReader = {
      ...chain,
      call: async (chainId, to, data) => {
        const out = await chain.call(chainId, to, data);
        if (data.startsWith("0x2d0335ab") && ++reads === 1) {
          chain.nonces.set(nonceKey, 1n);
          chain.allowances.set(allowanceKey, 100n);
        }
        return out;
      },
    };
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, reader, auth: allowance, active: true, amount: 1n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    } finally {
      clock.mockRestore();
    }
    expect(signed()).toEqual(["0"]);
    expect(relay.posts).toHaveLength(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(replaced);
    // Next try: past its nonce the record goes, and the 100 it left covers the gap of 1.
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n });
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(signed()).toEqual(["0"]);
  });

  it("a record whose nonce is ahead of the token's is never replaced by a signature at that future nonce", async () => {
    const { relay, ctx, signatures } = rail("fail-after-send");
    relay.state.mode = "ok";
    const record = { at: Date.now() - PENDING_GRANT_HOLD_MS - 1, attempt: "ahead", amount: "100", to: MANA, data: signedApprove(100n), nonce: "5" };
    localStorage.setItem(recordKey, JSON.stringify(record));
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 1n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(signatures()).toBe(0);
    expect(relay.posts).toHaveLength(0);
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(record);
  });

  it("with the relay off, a recorded approve that may still run says the approval can't be sent from here, not that it is confirming", async () => {
    const { ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
  });

  it("on a deployment whose relay runs on another chain, the same record says the approval can't be sent from here", async () => {
    const { ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: CHAIN.AMOY };
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
  });

  it("a record whose call is not this account's approve of its amount is none: nothing is sent from it", async () => {
    const { relay, ctx, signed } = rail("fail-after-send");
    relay.state.mode = "ok";
    const record = { at: Date.now() - PENDING_GRANT_HOLD_MS - 1, attempt: "odd", amount: "61", to: MANA, nonce: "0" };
    for (const data of ["0x00", signedApprove(62n)]) {
      localStorage.setItem(recordKey, JSON.stringify({ ...record, data }));
      expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    }
    localStorage.setItem(recordKey, JSON.stringify({ ...record, data: signedApprove(61n), to: BOOK.collection }));
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    // A fresh approve goes instead, recorded over it.
    await setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP });
    expect(signed()).toEqual(["0"]);
    expect(relayedApproval(relay.posts[0])?.amount).toBe(GAP);
  });

  it("two windows approving at once: the one holding the grant's lock signs and sends; the other asks the wallet nothing", async () => {
    const { relay, wallet, ctx } = rail("fail-after-send");
    relay.state.mode = "ok";
    const first = signingLater(wallet);
    const pending = setAuthorization({ review: freshReview(), ...ctx, provider: first.provider, auth: allowance, active: true, amount: GAP });
    await vi.waitFor(() => expect(first.asked()).toBe(1));
    // The first is still in the wallet: the second finds the lock taken and asks nothing.
    const second = signingLater(wallet);
    await expect(setAuthorization({ review: freshReview(), ...ctx, provider: second.provider, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(second.asked()).toBe(0);
    first.sign();
    await pending;
    expect(relay.posts).toHaveLength(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("a record another window left while this one was signing is never overwritten, and this approve is not sent", async () => {
    const { relay, wallet, ctx } = rail("fail-after-send");
    relay.state.mode = "ok";
    const signer = signingLater(wallet);
    const pending = setAuthorization({ review: freshReview(), ...ctx, provider: signer.provider, auth: allowance, active: true, amount: GAP });
    await vi.waitFor(() => expect(signer.asked()).toBe(1));
    const other = { at: Date.now(), attempt: "other", amount: "61", to: MANA, data: signedApprove(61n), nonce: "0" };
    localStorage.setItem(recordKey, JSON.stringify(other));
    signer.sign();
    await expect(pending).rejects.toBeInstanceOf(AuthorizationPendingError);
    expect(relay.posts).toHaveLength(0);
    expect(readPendingGrant(allowance, BOOK.buyer)?.attempt).toBe("other");
  });

  it("a purchase cancelled while the wallet signs records and sends nothing: an approval for another gap starts right after", async () => {
    const { relay, wallet, ctx, signed } = rail("fail-after-send");
    relay.state.mode = "ok";
    let live = true;
    const signer = signingLater(wallet);
    const pending = setAuthorization({ ...ctx, provider: signer.provider, review: freshReview(() => live), auth: allowance, active: true, amount: GAP });
    await vi.waitFor(() => expect(signer.asked()).toBe(1));
    live = false;
    signer.sign();
    await expect(pending).rejects.toBeInstanceOf(GrantCancelledError);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
    expect(relay.posts).toHaveLength(0);
    // Nothing recorded, so nothing waits: another gap is approved at once.
    await setAuthorization({ ...ctx, review: freshReview(() => true), auth: allowance, active: true, amount: 1n });
    expect(relay.posts.map((p) => relayedApproval(p)?.amount)).toEqual([1n]);
    expect(signed()).toEqual(["0", "0"]);
  });

  it("a replacement cancelled while the wallet signs it leaves the approve it was to replace recorded as it was, and sends nothing", async () => {
    const { relay, wallet, ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: 100n })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const replaced = readPendingGrant(allowance, BOOK.buyer)!;
    relay.state.mode = "ok";
    let live = true;
    const signer = signingLater(wallet);
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      const pending = setAuthorization({ ...ctx, provider: signer.provider, review: freshReview(() => live), auth: allowance, active: true, amount: 1n });
      await vi.waitFor(() => expect(signer.asked()).toBe(1));
      live = false;
      signer.sign();
      await expect(pending).rejects.toBeInstanceOf(GrantCancelledError);
    } finally {
      clock.mockRestore();
    }
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(replaced);
    expect(relay.posts).toHaveLength(1);
  });

  it("a cancelled purchase sends no recorded approve again, nor a replacement: the record stays as it was", async () => {
    const { relay, ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const recorded = readPendingGrant(allowance, BOOK.buyer);
    relay.state.mode = "ok";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      await expect(setAuthorization({ ...ctx, review: freshReview(() => false), auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(GrantCancelledError);
      await expect(setAuthorization({ ...ctx, review: freshReview(() => false), auth: allowance, active: true, amount: 1n })).rejects.toBeInstanceOf(GrantCancelledError);
    } finally {
      clock.mockRestore();
    }
    expect(relay.posts).toHaveLength(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(recorded);
  });

  it("without Web Locks an exact grant asks the wallet nothing", async () => {
    const { relay, wallet, ctx } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, locks: null, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
    expect(wallet.requests).toEqual([]);
    expect(relay.posts).toHaveLength(0);
  });

  it("relay only: a refusal the relay marked as not sent sends nothing from the wallet, and its record goes", async () => {
    const { relay, ctx, sent } = rail("refuse");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toThrow();
    expect(relay.posts).toHaveLength(1);
    expect(sent()).toEqual([]);
    expect(readPendingGrant(allowance, BOOK.buyer)).toBeNull();
  });

  it("relay only: with the relay off an exact grant sends nothing", async () => {
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
    const { relay, wallet, ctx, sent } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
    expect(wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction")).toEqual([]);
    expect(relay.posts).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it("relay only: on a deployment whose relay runs on another chain, an exact grant sends nothing", async () => {
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: CHAIN.AMOY };
    const { relay, wallet, ctx, sent } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
    expect(wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction")).toEqual([]);
    expect(relay.posts).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it("a grant this browser cannot record is not sent", async () => {
    const { relay, ctx, sent, signatures } = rail("fail-after-send");
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith("dcl-shop-exact-grant:")) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    try {
      await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(GrantNotRecordedError);
    } finally {
      full.mockRestore();
    }
    expect(signatures()).toBe(1);
    expect(relay.posts).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it("an ordinary grant whose answer was lost isn't sent from the wallet too, and neither is one the relay didn't send until its owner chose to pay", async () => {
    const { relay, ctx, sent } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true })).rejects.toMatchObject({ reason: "relayer-unreachable" });
    expect(sent()).toEqual([]);
    resetAttemptsForTests();
    relay.state.mode = "refuse";
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true })).rejects.toMatchObject({ reason: "relayer-rejected", call: { from: BOOK.buyer, to: allowance.contractAddress } });
    expect(sent()).toEqual([]);
    await setAuthorization({ review: freshReview(), ...ctx, gasless: false, auth: allowance, active: true });
    expect(sent()).toEqual([maxUint256]);
  });
  it("an exact grant with its rail's relay off sends nothing, not even its recorded approve again: the record stays as it was", async () => {
    const { relay, ctx, signatures } = rail("fail-after-send");
    await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(AuthorizationPendingError);
    const record = readPendingGrant(allowance, BOOK.buyer);
    relay.state.mode = "ok";
    const clock = later(PENDING_GRANT_HOLD_MS + 1);
    try {
      // The deployment's relay is on; this caller's rail says off.
      await expect(setAuthorization({ review: freshReview(), ...ctx, gasless: false, auth: allowance, active: true, amount: GAP })).rejects.toBeInstanceOf(ExactGrantUnavailableError);
    } finally {
      clock.mockRestore();
    }
    expect(relay.posts).toHaveLength(1);
    expect(signatures()).toBe(1);
    expect(readPendingGrant(allowance, BOOK.buyer)).toEqual(record);
  });

  it("an exact grant with its rail's relay on goes through the relay when the deployment's is off", async () => {
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
    const { relay, ctx, sent } = rail("ok");
    await setAuthorization({ review: freshReview(), ...ctx, gasless: true, auth: allowance, active: true, amount: GAP });
    expect(relay.posts).toHaveLength(1);
    expect(sent()).toEqual([]);
  });

  describe("only through the relay (the in-world Shop's, whose sale goes only through it)", () => {
    const asked = (wallet: { requests: { method: string }[] }, method: string) => wallet.requests.filter((r) => r.method === method).length;
    const grant = (ctx: ReturnType<typeof rail>["ctx"], more: { gasless?: boolean; relayOnly?: boolean; walletKind?: "web3" | "managed" } = {}) =>
      setAuthorization({ review: freshReview(), ...ctx, relayOnly: true, ...more, auth: allowance, active: true }).then(
        () => null,
        (e: unknown) => e,
      );

    it("with the relay off nothing is signed, posted or sent from the wallet", async () => {
      (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
      const { relay, wallet, ctx } = rail("ok");
      const e = await grant(ctx);
      expect(e).toBeInstanceOf(GaslessUnavailableError);
      expect((e as GaslessUnavailableError).reason).toBe("disabled");
      expect(asked(wallet, "eth_signTypedData_v4")).toBe(0);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
      expect(relay.posts).toHaveLength(0);
    });

    it("its rail's setting wins over the deployment's: off for it, nothing is signed, posted or sent", async () => {
      const { relay, wallet, ctx } = rail("ok");
      const e = await grant(ctx, { gasless: false });
      expect((e as GaslessUnavailableError).reason).toBe("disabled");
      expect(asked(wallet, "eth_signTypedData_v4")).toBe(0);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
      expect(relay.posts).toHaveLength(0);
    });

    it("on for it with the deployment's off, it goes through the relay and the allowance is set", async () => {
      (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { gasless: false };
      const { chain, relay, wallet, ctx } = rail("ok");
      expect(await grant(ctx, { gasless: true })).toBeNull();
      expect(relay.posts).toHaveLength(1);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
      expect(chain.allowances.get(allowanceKey)).toBe(maxUint256);
    });

    it("a refusal the relay marked as not sent is the error: the wallet never sends it instead", async () => {
      const { relay, wallet, ctx } = rail("refuse");
      const e = await grant(ctx);
      expect((e as GaslessUnavailableError).reason).toBe("relayer-rejected");
      expect(relay.posts).toHaveLength(1);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });

    it("a lost answer is the error, never a second approve from the wallet", async () => {
      const { relay, wallet, ctx } = rail("fail-after-send");
      const e = await grant(ctx);
      expect((e as GaslessUnavailableError).reason).toBe("relayer-unreachable");
      expect(relay.posts).toHaveLength(1);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });

    it("an unreachable relay too", async () => {
      const { wallet, ctx } = rail("down");
      const e = await grant(ctx);
      expect((e as GaslessUnavailableError).reason).toBe("relayer-unreachable");
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });

    it("a relayed approve that reverted is never sent again from the wallet", async () => {
      const { relay, wallet, ctx } = rail("ok", () => "reverted");
      expect(await grant(ctx)).toBeInstanceOf(TxRevertedError);
      expect(relay.posts).toHaveLength(1);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });

    it("off the relay's chain it is refused before the wallet is asked anything", async () => {
      (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: CHAIN.AMOY };
      const { relay, wallet, ctx } = rail("ok");
      const e = await grant(ctx);
      expect(e).toBeInstanceOf(NoSenderError);
      expect((e as Error).message).toMatch(/only through the fee-free relay/);
      expect(wallet.requests).toEqual([]);
      expect(relay.posts).toHaveLength(0);
    });

    it("an allowance a sale tops up goes the same way: refused, nothing from the wallet; one already covering asks nothing", async () => {
      const { chain, relay, wallet, ctx } = rail("refuse");
      await expect(ensureAuthorization({ review: freshReview(), ...ctx, relayOnly: true, auth: allowance, requiredWei: 5n })).rejects.toBeInstanceOf(GaslessUnavailableError);
      expect(relay.posts).toHaveLength(1);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
      chain.allowances.set(allowanceKey, 5n);
      await ensureAuthorization({ review: freshReview(), ...ctx, relayOnly: true, auth: allowance, requiredWei: 5n });
      expect(relay.posts).toHaveLength(1);
    });

    it("control: without it, the same refusal sends nothing from the wallet either, and names the call its owner may pay for", async () => {
      const { ctx, sent } = rail("refuse");
      expect(await grant(ctx, { relayOnly: false })).toMatchObject({ reason: "relayer-rejected", call: { to: allowance.contractAddress } });
      expect(sent()).toEqual([]);
    });

    it("without it, one that another tab is making ends the press, though that tab is done before the wallet would be asked", async () => {
      const { relay, wallet, ctx } = rail("ok");
      const locks = createFakeLocks();
      vi.stubGlobal("navigator", Object.defineProperty(Object.create(navigator), "locks", { value: locks }));
      onTestFinished(() => void vi.unstubAllGlobals());
      const name = `dcl-shop-attempt-lock:v1:${subjectOf({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: allowance.contractAddress, data: encodeAuthorizationCall(allowance, true) })}`;
      let done!: () => void;
      const other = locks.request(name, () => new Promise<void>((resolve) => (done = resolve)));
      // The other tab leaves right after this one found it busy: no request of its own, nor any trace of one.
      const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>;
      let refused = 0;
      locks.request = (async (...args: unknown[]) => {
        const busy = args[0] === name && locks.held.has(name);
        try {
          return await request(...args);
        } finally {
          if (busy && ++refused) {
            done();
            await other;
          }
        }
      }) as typeof locks.request;
      expect(await grant(ctx, { relayOnly: false })).toBeInstanceOf(AttemptBusyError);
      expect(refused).toBe(1);
      expect([asked(wallet, "eth_signTypedData_v4"), relay.posts.length, asked(wallet, "eth_sendTransaction")]).toEqual([0, 0, 0]);
    });

    it("without it, a storage that fails once ends the press", async () => {
      const { relay, wallet, ctx } = rail("ok");
      const review = freshReview();
      const write = Storage.prototype.setItem;
      let failed = 0;
      const once = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
        if (key.startsWith("dcl-shop-attempt-probe") && failed++ === 0) throw new DOMException("full", "QuotaExceededError");
        write.call(this, key, value);
      });
      const e = await setAuthorization({ review, ...ctx, auth: allowance, active: true }).catch((e: unknown) => e);
      once.mockRestore();
      expect(e).toBeInstanceOf(AttemptsUnreadableError);
      expect([failed, asked(wallet, "eth_signTypedData_v4"), relay.posts.length, asked(wallet, "eth_sendTransaction")]).toEqual([1, 0, 0, 0]);
    });

    it.each<[string, Error]>([
      ["its own refusal", new RefusedBeforeWallet("Your wallet is on another account.")],
      ["another error it marks as one", refusedBeforeWallet(new Error("Your wallet moved."))],
    ])("without it, a signature the page refused before the wallet got it is never sent from the wallet instead: %s", async (_what, refusal) => {
      const { relay, wallet, ctx } = rail("ok");
      const original = wallet.request.bind(wallet);
      wallet.request = (async (args: { method: string; params?: unknown[] }) => (args.method === "eth_signTypedData_v4" ? Promise.reject(refusal) : original(args as never))) as typeof wallet.request;
      expect(await grant(ctx, { relayOnly: false })).toBe(refusal);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
      expect(relay.posts).toHaveLength(0);
    });

    it("tells the relay's hash before its receipt is waited for", async () => {
      const { chain, ctx } = rail("ok");
      const told: unknown[] = [];
      const receipt = chain.receipt.bind(chain);
      chain.receipt = async (chainId, hash) => {
        told.push("waited");
        return receipt(chainId, hash);
      };
      await setAuthorization({ review: freshReview(), ...ctx, onRelayed: (hash) => told.push(hash), auth: allowance, active: false });
      expect(told.slice(0, 2)).toEqual([expect.stringMatching(/^0x[0-9a-f]{64}$/), "waited"]);
    });

    it("one that reverted on chain is said to have, and the wallet isn't asked for it", async () => {
      const { chain, wallet, ctx } = rail("ok");
      const receipt = chain.receipt.bind(chain);
      chain.receipt = async (chainId, hash) => {
        const mined = await receipt(chainId, hash);
        return mined && { ...mined, status: "reverted" };
      };
      await expect(setAuthorization({ review: freshReview(), ...ctx, auth: allowance, active: false })).rejects.toBeInstanceOf(TxRevertedError);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });

    it("control: without it, its rail's relay off sends from the wallet, never through the relay", async () => {
      const { relay, ctx, sent } = rail("ok");
      expect(await grant(ctx, { relayOnly: false, gasless: false })).toBeNull();
      expect(relay.posts).toHaveLength(0);
      expect(sent()).toEqual([maxUint256]);
    });

    it("control: an in-app wallet never falls back, relay only or not", async () => {
      const { wallet, ctx } = rail("refuse");
      expect(await grant(ctx, { relayOnly: false, walletKind: "managed" })).toBeInstanceOf(GaslessUnavailableError);
      expect(asked(wallet, "eth_sendTransaction")).toBe(0);
    });
  });
});
