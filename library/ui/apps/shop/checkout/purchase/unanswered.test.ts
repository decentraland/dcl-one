// @vitest-environment jsdom
// A relayed MANA payment whose answer was lost, end to end through the executor: the relay here keeps what it was sent as
// the node's does (the same signed bytes answer the first transaction, and run once), and the chain spends the nonce.
import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { partitionCart, type CartGroup } from "@shop/cart/partition";
import type { CartStorage, CartStore } from "@shop/cart/store";
import { CHECKOUT_KEY_PREFIX, manaPaymentLock } from "@shop/checkout/persistenceKeys";
import { createSpendGuard } from "@shop/checkout/purchase/spend-guard";
import { NO_REVIEW, reviewAttempt } from "@shop/model/review";
import type { Session } from "@shop/model/settlement";
import { BOOK, storeMint, wearableResale, web2, web3 } from "@shop/payment/fixtures";
import { createCartStore } from "@dcl/one-ui/apps/shop/wallet-account";
import { decodeExecuteMetaTransaction } from "../chain/metatx";
import { createFakeChain, createFakeEvidence, createFakeLocks, createFakeShop, createFakeWallet, resaleTrade, type FakeChain, type FakeEvidence } from "../fakes";
import { reviewCart, type ResolvedLine } from "./cart";
import { AFTER_PENDING, CHANGED_ELSEWHERE, runGroup, runGroups, watchGroup, type CheckoutDeps } from "./executor";
import { UNANSWERED_ELSEWHERE, unansweredElsewhere } from "./unanswered";

const HOUR = 60 * 60_000;
const START = Date.UTC(2026, 0, 1);

type Sent = { to: string; data: Hex };

/** The transaction the relay sends its post `n` in. */
const hashOf = (n: number) => `0x${"f".repeat(56)}${n.toString(16).padStart(8, "0")}` as Hex;

const MINUTE = 60_000;

const MAY_STILL_RUN = expect.stringContaining("may also have gone out in another transaction");

/**
 * The relay as the node runs it: the first post of some bytes is sent, and the same bytes answer that transaction for 15
 * minutes. Past those, while their nonce is unused, they are sent again in another one, or answered as before when they
 * can't be; a day later it has forgotten them.
 * `fate` decides the next posts: `lostRequest` never reaches it, `lostAnswer` reaches it and is sent unanswered,
 * `refuse` can't be sent, `throttle` only says to wait.
 */
function nodeRelay(chain: FakeChain, evidence: FakeEvidence) {
  const known = new Map<string, { hash: Hex; at: number }>();
  const nonces = () => [...chain.nonces.values()].reduce((sum, n) => sum + n, 0n);
  const mine = ({ to, data }: Sent, from: string, hash: Hex) => {
    const style = data.startsWith("0x0c53c51c") ? "functionSignature" : "functionData";
    evidence.execute(to, from, decodeExecuteMetaTransaction(style, data)!.functionData, hash);
    chain.receipts.set(hash, "success");
  };
  const posts: Sent[] = [];
  const relay = {
    fate: "answer" as "answer" | "lostRequest" | "lostAnswer" | "refuse" | "throttle",
    /** The `Retry-After` of a `throttle`, in seconds. */
    retryAfter: null as string | null,
    /** Whether what it sends is mined at once. */
    mines: true,
    posts,
    /** The transaction post `n` (from 1) went out in is mined: it runs, and spends the nonce. */
    mine: (n: number) => mine(posts[n - 1]!, BOOK.buyer, hashOf(n)),
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      const { from, params } = (JSON.parse(String(init?.body)) as { transactionData: { from: string; params: [string, Hex] } }).transactionData;
      const [to, data] = params;
      posts.push({ to, data });
      if (relay.fate === "lostRequest") throw new TypeError("Failed to fetch");
      if (relay.fate === "throttle") return Response.json({ ok: false, not_sent: true, code: "rate_limited" }, { status: 429, headers: relay.retryAfter ? { "Retry-After": relay.retryAfter } : {} });
      const seen = known.get(data);
      const age = seen ? Date.now() - seen.at : Infinity;
      if (seen && (age < 15 * MINUTE || (age < 24 * HOUR && nonces() > 0n))) return Response.json({ ok: true, txHash: seen.hash, deduplicated: true });
      if (seen && age < 24 * HOUR && relay.fate === "refuse") return Response.json({ ok: true, txHash: seen.hash, deduplicated: true });
      if (relay.fate === "refuse") return Response.json({ ok: false, not_sent: true, message: "execution reverted" }, { status: 400 });
      const hash = hashOf(posts.length);
      known.set(data, { hash, at: Date.now() });
      if (relay.mines) mine({ to, data }, from, hash);
      if (relay.fate === "lostAnswer") throw new TypeError("Failed to fetch");
      return Response.json({ ok: true, txHash: hash });
    }) as unknown as typeof fetch,
  };
  return relay;
}

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

type Browser = Awaited<ReturnType<typeof browser>>;

/** One browser with the buyer's cart, ready to pay one line in MANA; `tab()` opens the cart in another of its tabs. */
async function browser(opts: { session?: Session; mint?: boolean; endsAt?: number; storage?: CartStorage } = {}) {
  const session = opts.session ?? web2();
  const storage = opts.storage ?? memoryStorage();
  const chain = createFakeChain();
  const evidence = createFakeEvidence(chain);
  const relay = nodeRelay(chain, evidence);
  const wallet = createFakeWallet();
  const locks = createFakeLocks();
  const venue = opts.mint ? "0x214ffc0f0103735728dc66b61a22e4f163e275ae" : BOOK.marketplace.contract;
  chain.allowances.set(`137:${BOOK.buyer}:${venue}`, 10n ** 24n);
  const offer = opts.mint ? storeMint(session) : wearableResale(session);
  const trade = resaleTrade();
  if (opts.endsAt) trade.checks.expiration = opts.endsAt;

  const tab = (over: Partial<CheckoutDeps["ctx"]> = {}) => {
    const store = createCartStore({ storage: () => storage });
    store.scopeTo(BOOK.buyer);
    let clock = 0;
    const ctx: CheckoutDeps["ctx"] = {
      review: reviewAttempt(),
      buyer: BOOK.buyer,
      provider: wallet,
      reader: chain,
      client: createFakeShop({}).client,
      walletKind: session.kind === "web3" ? "web3" : "managed",
      relayerUrl: "https://node.test/transactions-api/v1",
      fetchImpl: relay.fetchImpl,
      gasless: true,
      locks,
      wait: { timeoutMs: 30, pollMs: 10, now: () => clock, sleep: async (ms) => void (clock += ms) },
      ...over,
    };
    const deps: CheckoutDeps = { ctx, store, guard: createSpendGuard(), manaEvidence: evidence };
    return { store, deps, group: () => store.getSnapshot().checkout!.groups[0]!, checkAgain: () => watchGroup(deps, store.getSnapshot().checkout!.groups[0]!) };
  };

  const first = tab();
  const line = first.store.add({ asset: offer.asset, listing: opts.mint ? {} : { tradeId: "trade-resale-1" }, display: { name: "Line" }, seen: offer });
  first.store.setMethod(line.id, "mana");
  const priced = [{ line: first.store.getSnapshot().lines[0]!, offer }];
  const groups: CartGroup[] = partitionCart(priced, session, { manaBalance: 10n ** 24n as never, report: () => {} }).groups;
  const review = await reviewCart(priced, session, BOOK.buyer, { trade: async () => trade, store: async () => ({ priceWei: (2_300n * 10n ** 15n).toString(), available: 10 }), coupon: async () => undefined });
  const resolved = new Map<string, ResolvedLine>(review.buyable.map((r) => [r.line.id, r]));
  first.store.startCheckout(groups);
  const pay = (from: { deps: CheckoutDeps } = first) => runGroup(from.deps, groups[0]!, resolved);
  const signatures = () => wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").length;
  const nonce = () => chain.nonces.get(`${venue}:${BOOK.buyer}`) ?? 0n;
  return { ...first, tab, pay, groups, resolved, chain, evidence, relay, wallet, locks, storage, venue, signatures, nonce };
}

/** Everything the relay was sent is the one signed payment. */
const sentOnePayment = (b: Browser) => new Set(b.relay.posts.map((p) => p.data)).size === 1;

describe("a MANA payment whose answer was lost", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("is kept with its nonce before it is sent", async () => {
    const b = await browser();
    b.chain.nonces.set(`${b.venue}:${BOOK.buyer}`, 7n);
    let stored = "";
    const relayed = b.relay.fetchImpl;
    b.deps.ctx.fetchImpl = (async (url: string, init?: RequestInit) => {
      stored = b.storage.getItem(CHECKOUT_KEY_PREFIX + BOOK.buyer) ?? "";
      return relayed(url, init);
    }) as typeof fetch;
    b.relay.fate = "lostRequest";
    await b.pay();
    const group = (JSON.parse(stored) as { groups: { payment: { to: string; data: string; nonce: string; firstSentAt: number } }[] }).groups[0]!;
    expect(group.payment).toMatchObject({ to: b.venue, data: b.relay.posts[0]!.data, nonce: "7", firstSentAt: START });
  });

  it("isn't sent at all when the browser can't keep it", async () => {
    const storage = memoryStorage();
    const b = await browser({ storage });
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(await b.pay()).toMatchObject({ status: "failed", failure: { kind: "rejected", message: expect.stringContaining("couldn't keep a record") } });
    expect(b.relay.posts).toHaveLength(0);
    expect(b.group().status).toBe("failed");
  });

  it("sent and unanswered, ends bought when the buyer checks again: one payment, one signature", async () => {
    const b = await browser();
    b.relay.fate = "lostAnswer";
    expect(await b.pay()).toEqual({ status: "pending", txHash: null });
    b.relay.fate = "answer";
    expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
    expect(b.group()).toMatchObject({ status: "confirmed", txHash: expect.stringMatching(/^0x/) });
    expect(b.nonce()).toBe(1n);
    expect(b.signatures()).toBe(1);
  });

  it("sent, unanswered and not mined yet, is asked for again with the same bytes and followed by the first transaction", async () => {
    const b = await browser();
    b.relay.mines = false;
    b.relay.fate = "lostAnswer";
    await b.pay();
    b.relay.fate = "answer";
    expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
    expect(b.relay.posts).toHaveLength(2);
    expect(sentOnePayment(b)).toBe(true);
  });

  it("that never reached the relay goes out as the same bytes after a reload, once", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    expect(await b.pay()).toEqual({ status: "pending", txHash: null });
    b.relay.fate = "answer";
    const reloaded = b.tab();
    expect(await reloaded.checkAgain()).toMatchObject({ status: "confirmed" });
    expect(sentOnePayment(b)).toBe(true);
    expect(b.nonce()).toBe(1n);
    expect(b.signatures()).toBe(1);
  });

  it("isn't sent again while its seller doesn't sell the token or that can't be read, and goes out as it was once it can", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    b.relay.fate = "answer";
    const permission = `137:${BOOK.collection}:${BOOK.reseller}:${b.venue}`.toLowerCase();
    b.chain.approvals.set(permission, false);
    expect(await b.checkAgain()).toMatchObject({ status: "pending", txHash: null });
    b.chain.approvals.set(permission, true);
    const read = b.chain.blockNumber;
    b.chain.blockNumber = async () => {
      throw new Error("the RPC is down");
    };
    expect(await b.checkAgain()).toMatchObject({ status: "pending", txHash: null });
    expect(b.relay.posts).toHaveLength(1);
    b.chain.blockNumber = read;
    expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
    expect([b.relay.posts.length, sentOnePayment(b), b.signatures(), b.nonce()]).toEqual([2, true, 1, 1n]);
  });

  it("a mint's is sent again the same way", async () => {
    const b = await browser({ mint: true });
    b.relay.fate = "lostRequest";
    await b.pay();
    b.relay.fate = "answer";
    expect(await b.tab().checkAgain()).toMatchObject({ status: "confirmed" });
    expect(sentOnePayment(b)).toBe(true);
    expect(b.nonce()).toBe(1n);
  });

  it("isn't signed when the chain can't be read first: nothing could settle it later", async () => {
    const b = await browser({ mint: true });
    b.evidence.finalized = async () => {
      throw new Error("RPC down");
    };
    expect(await b.pay()).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("couldn't check the network") } });
    expect(b.signatures()).toBe(0);
    expect(b.group().status).toBe("failed");
  });

  describe("sent again once the relay had stopped answering with its first transaction", () => {
    /** The mint's first transaction is still unmined, and checking again put the same bytes in a second one. */
    async function inTwoTransactions() {
      const b = await browser({ mint: true });
      b.relay.mines = false;
      b.relay.fate = "lostAnswer";
      await b.pay();
      later(16 * MINUTE);
      b.relay.fate = "answer";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      expect(sentOnePayment(b)).toBe(true);
      return b;
    }

    it("ends bought when the first one ran and the second reverted on the spent nonce", async () => {
      const b = await inTwoTransactions();
      b.relay.mine(1);
      b.chain.receipts.set(hashOf(2), "reverted");
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
      expect(b.group()).toMatchObject({ status: "confirmed", txHash: hashOf(1) });
      expect(b.signatures()).toBe(1);
    });

    it("ends bought when the first one ran and the second never shows", async () => {
      const b = await inTwoTransactions();
      b.relay.mine(1);
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
    });

    it("stays pending when the second reverted with the nonce unused: the first may still run", async () => {
      const b = await inTwoTransactions();
      b.chain.receipts.set(hashOf(2), "reverted");
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2), wait: MAY_STILL_RUN });
      expect(await b.pay()).toMatchObject({ status: "skipped" });
      b.relay.mine(1);
      expect(await b.tab().checkAgain()).toMatchObject({ status: "confirmed", txHash: hashOf(1) });
    });

    it("stays pending when the second reverted and the chain can't be read", async () => {
      const b = await inTwoTransactions();
      b.relay.mine(1);
      b.chain.receipts.set(hashOf(2), "reverted");
      const { finalized } = b.evidence;
      b.evidence.finalized = async () => {
        throw new Error("RPC down");
      };
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2), wait: MAY_STILL_RUN });
      b.evidence.finalized = finalized;
      expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
    });

    it("ends not bought when another call spent the nonce", async () => {
      const b = await inTwoTransactions();
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      b.chain.receipts.set(hashOf(2), "reverted");
      expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted", message: expect.stringContaining("took its place") } });
      expect(b.group().status).toBe("failed");
    });
  });

  describe("sent again after the buyer's clock was set back", () => {
    /** Sixteen minutes passed for the relay, which sent the bytes in a second transaction, and twelve by this clock. */
    async function inTwoTransactionsUnseen({ firstRuns = true, secondReverts = true } = {}) {
      const b = await browser({ mint: true });
      b.relay.mines = false;
      b.relay.fate = "lostAnswer";
      await b.pay();
      later(12 * MINUTE);
      b.relay.fate = "answer";
      b.deps.ctx.fetchImpl = (async (url: string, init?: RequestInit) => {
        later(4 * MINUTE);
        const answer = await b.relay.fetchImpl(url, init);
        later(-4 * MINUTE);
        return answer;
      }) as typeof fetch;
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      expect(b.group().payment!.unansweredAt - b.group().payment!.firstSentAt).toBe(12 * MINUTE);
      if (firstRuns) b.relay.mine(1);
      if (secondReverts) b.chain.receipts.set(hashOf(2), "reverted");
      return b;
    }

    it("ends bought when the first one ran and the second reverted", async () => {
      const b = await inTwoTransactionsUnseen();
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
    });

    it("ends bought when the first one ran and the second never shows", async () => {
      const b = await inTwoTransactionsUnseen({ secondReverts: false });
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
    });

    it("stays pending while neither shows and the nonce is unused", async () => {
      const b = await inTwoTransactionsUnseen({ firstRuns: false, secondReverts: false });
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      expect(b.group().status).toBe("pending");
    });

    it("stays pending when the second reverted and the nonce can't be read", async () => {
      const b = await inTwoTransactionsUnseen();
      b.chain.call = async () => {
        throw new Error("RPC down");
      };
      b.evidence.finalized = async () => {
        throw new Error("RPC down");
      };
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      expect(b.group().status).not.toBe("failed");
    });
  });

  describe("read slowly, while it ended and the buyer paid again", () => {
    /** A read that `answer()` lets through. */
    function held<T>(real: () => Promise<T>) {
      let answer: (() => void) | undefined;
      return {
        read: () => new Promise<T>((resolve) => (answer = () => resolve(real()))),
        asked: () => vi.waitFor(() => expect(answer).toBeDefined()),
        answer: () => answer!(),
      };
    }
    const slowEvidence = (b: Browser) => {
      const slow = held(() => b.evidence.finalized(137));
      vi.spyOn(b.evidence, "finalized").mockImplementationOnce(slow.read);
      return slow;
    };

    /** The first payment ends while `slow` still reads it, and the next one gets no answer. */
    async function paidAgain(b: Browser, slow: { asked(): Promise<void>; answer(): void }) {
      const first = b.checkAgain();
      await slow.asked();
      expect(await b.checkAgain()).toMatchObject({ status: "failed" });
      // The fake wallet signs every payment alike: a day later the relay takes the next one for a new one.
      later(25 * HOUR);
      b.relay.mines = true;
      b.relay.fate = "lostAnswer";
      expect(await b.pay()).toMatchObject({ status: "pending" });
      const next = b.group();
      expect(next).toMatchObject({ status: "submitted", payment: { data: b.relay.posts.at(-1)!.data } });
      slow.answer();
      expect(await first).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
      expect(b.group()).toEqual(next);
      expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
    }

    /** Each way a payment ends, and the read of it that is slow. */
    const ENDINGS: [string, () => Promise<{ b: Browser; slow: { asked(): Promise<void>; answer(): void } }>][] = [
      [
        "sent and unanswered",
        async () => {
          const b = await browser({ mint: true });
          b.relay.fate = "lostRequest";
          await b.pay();
          b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
          return { b, slow: slowEvidence(b) };
        },
      ],
      [
        "sent in two transactions",
        async () => {
          const b = await browser({ mint: true });
          b.relay.mines = false;
          b.relay.fate = "lostAnswer";
          await b.pay();
          later(16 * MINUTE);
          b.relay.fate = "answer";
          await b.checkAgain();
          b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
          b.chain.receipts.set(hashOf(2), "reverted");
          return { b, slow: slowEvidence(b) };
        },
      ],
      [
        "sent in one transaction that reverted",
        async () => {
          const b = await browser({ mint: true });
          b.relay.mines = false;
          expect(await b.pay()).toMatchObject({ status: "pending", txHash: hashOf(1) });
          b.chain.receipts.set(hashOf(1), "reverted");
          const slow = held(() => b.chain.receipt(137, hashOf(1)));
          vi.spyOn(b.chain, "receipt").mockImplementationOnce(slow.read);
          return { b, slow };
        },
      ],
    ];

    it.each(ENDINGS)("%s, leaves the next payment alone", async (_sent, ended) => {
      const { b, slow } = await ended();
      await paidAgain(b, slow);
    });

    it.each(ENDINGS)("%s, fails for both of two checks at once", async (_sent, ended) => {
      const { b, slow } = await ended();
      const second = b.checkAgain();
      await slow.asked();
      const first = await b.checkAgain();
      expect(first).toMatchObject({ status: "failed" });
      const stored = b.group();
      slow.answer();
      expect(await second).toEqual(first);
      expect(b.group()).toEqual(stored);
    });

    it("bought, is bought for both of two checks at once", async () => {
      const b = await browser({ mint: true });
      b.relay.fate = "lostAnswer";
      await b.pay();
      const slow = slowEvidence(b);
      const second = b.checkAgain();
      await slow.asked();
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
      const stored = b.group();
      slow.answer();
      expect(await second).toEqual({ status: "confirmed", txHash: hashOf(1) });
      expect(b.group()).toEqual(stored);
    });

    it("ended by one check while another sends it again, fails for both", async () => {
      const b = await browser({ mint: true });
      b.relay.fate = "lostRequest";
      await b.pay();
      const slow = slowEvidence(b);
      const first = b.checkAgain();
      await slow.asked();
      const sending = held<Response>(() => Promise.reject(new TypeError("Failed to fetch")));
      b.deps.ctx.fetchImpl = sending.read;
      const second = b.checkAgain();
      await sending.asked();
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      slow.answer();
      const ended = await first;
      expect(ended).toMatchObject({ status: "failed" });
      const stored = b.group();
      sending.answer();
      expect(await second).toEqual(ended);
      expect(b.group()).toEqual(stored);
    });

    it("bought, leaves the item's next purchase alone", async () => {
      const b = await browser({ mint: true });
      b.relay.mines = false;
      expect(await b.pay()).toMatchObject({ status: "pending", txHash: hashOf(1) });
      b.relay.mine(1);
      const slow = held(() => b.chain.receipt(137, hashOf(1)));
      vi.spyOn(b.chain, "receipt").mockImplementationOnce(slow.read);
      const first = b.checkAgain();
      await slow.asked();
      expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
      b.store.replaceCheckout(null);
      b.store.startCheckout(b.groups);
      later(25 * HOUR);
      b.relay.fate = "lostRequest";
      expect(await b.pay()).toMatchObject({ status: "pending", txHash: null });
      const next = b.group();
      slow.answer();
      expect(await first).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
      expect(b.group()).toEqual(next);
    });
  });

  it("sent in one transaction that reverted with the nonce unused, ends not bought", async () => {
    const b = await browser({ mint: true });
    b.relay.mines = false;
    b.relay.fate = "lostAnswer";
    await b.pay();
    later(10 * MINUTE);
    b.relay.fate = "answer";
    b.chain.receipts.set(hashOf(1), "reverted");
    expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
    expect(b.relay.posts).toHaveLength(2);
  });

  it("is never paid for a second time meanwhile: the group doesn't run again, nor does another group of the checkout", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    expect(await b.pay()).toMatchObject({ status: "skipped" });
    const other = { ...b.groups[0]!, keyId: "another" };
    b.store.replaceCheckout({ ...b.store.getSnapshot().checkout!, groups: [b.group(), { ...b.group(), keyId: "another", status: "idle", payment: undefined }] });
    expect(await runGroups(b.deps, [other], b.resolved)).toEqual({ another: { status: "skipped", reason: AFTER_PENDING } });
    expect(b.signatures()).toBe(1);
  });

  it("a page only following it sends nothing", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    b.relay.fate = "answer";
    expect(await b.tab({ review: NO_REVIEW }).checkAgain()).toEqual({ status: "pending", txHash: null });
    expect(b.relay.posts).toHaveLength(1);
  });

  it("without an answer again, stays pending with the same payment kept", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    later(HOUR);
    expect(await b.checkAgain()).toEqual({ status: "pending", txHash: null });
    expect(b.group()).toMatchObject({ status: "submitted", payment: { data: b.relay.posts[0]!.data, firstSentAt: START, unansweredAt: START + HOUR } });
  });

  describe("when the relay says it was never sent", () => {
    it("ends not bought, and the buyer can pay again", async () => {
      const b = await browser();
      b.relay.fate = "lostRequest";
      await b.pay();
      later(2 * 60_000);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "rejected" } });
      expect(b.group()).toMatchObject({ status: "failed" });
      expect(b.group().payment).toBeUndefined();
      b.relay.fate = "answer";
      expect(await b.pay()).toMatchObject({ status: "confirmed" });
      expect(b.nonce()).toBe(1n);
    });

    it("stays pending when it only said to wait: that says nothing of the first request", async () => {
      const b = await browser({ mint: true });
      const relayerUrl = "https://throttled.test/transactions-api/v1";
      b.relay.mines = false;
      b.relay.fate = "lostAnswer";
      await b.pay();
      later(2 * MINUTE);
      b.relay.fate = "throttle";
      b.relay.retryAfter = "60";
      const tab = b.tab({ relayerUrl });
      const waiting = { status: "pending", txHash: null, wait: expect.stringContaining("Too many fee-free requests") };
      expect(await tab.checkAgain()).toEqual(waiting);
      expect(tab.group()).toMatchObject({ status: "submitted", payment: { data: b.relay.posts[0]!.data, unansweredAt: START } });
      const posts = b.relay.posts.length;
      expect(await tab.checkAgain()).toEqual(waiting);
      expect(b.relay.posts).toHaveLength(posts);
      expect(tab.group().status).toBe("submitted");
      later(2 * MINUTE);
      b.relay.fate = "answer";
      b.relay.mine(1);
      expect(await tab.checkAgain()).toMatchObject({ status: "confirmed", txHash: hashOf(1) });
      expect(b.signatures()).toBe(1);
    });

    it("stays pending while the first request may still be on its way", async () => {
      const b = await browser();
      b.relay.fate = "lostRequest";
      await b.pay();
      later(5_000);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: null });
      expect(b.group().payment).toMatchObject({ unansweredAt: START });
    });

    it("stays pending a day after the first request, however recent the last one: the relay has forgotten it", async () => {
      const b = await browser();
      b.relay.fate = "lostRequest";
      await b.pay();
      later(23 * HOUR);
      await b.checkAgain();
      later(2 * HOUR);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: null });
      expect(b.group().status).toBe("submitted");
    });

    it("ends bought when it ran after all and the relay has forgotten it", async () => {
      const b = await browser();
      b.relay.fate = "lostAnswer";
      await b.pay();
      later(48 * HOUR);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toMatchObject({ status: "confirmed" });
      expect(b.nonce()).toBe(1n);
    });
  });

  it("ends not bought once its listing is over with the nonce unused, and sends nothing", async () => {
    const b = await browser({ endsAt: START + HOUR });
    b.relay.fate = "lostRequest";
    await b.pay();
    b.relay.fate = "answer";
    later(3 * HOUR);
    expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "rejected", message: expect.stringContaining("listing ended") } });
    expect(b.relay.posts).toHaveLength(1);
  });

  it("ends not bought when another call spent its nonce, and sends nothing", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
    b.relay.fate = "answer";
    expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "rejected", message: expect.stringContaining("took its place") } });
    expect(b.relay.posts).toHaveLength(1);
    expect(b.nonce()).toBe(1n);
  });

  it("stays pending while the chain can't be read and the relay doesn't answer", async () => {
    const b = await browser();
    b.relay.fate = "lostAnswer";
    await b.pay();
    b.evidence.finalized = async () => {
      throw new Error("RPC down");
    };
    b.relay.fate = "lostRequest";
    expect(await b.checkAgain()).toEqual({ status: "pending", txHash: null });
    expect(b.group().status).toBe("submitted");
  });

  it("from a cart stored before payments were kept, stays pending and sends nothing", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    b.store.replaceCheckout({ ...b.store.getSnapshot().checkout!, groups: [{ ...b.group(), payment: undefined }] });
    b.relay.fate = "answer";
    expect(await b.tab().checkAgain()).toEqual({ status: "pending", txHash: null });
    expect(b.relay.posts).toHaveLength(1);
    expect(b.signatures()).toBe(1);
  });

  it("stored as a call another account signed, is never sent", async () => {
    const b = await browser();
    b.relay.fate = "lostRequest";
    await b.pay();
    b.relay.fate = "answer";
    const other = b.tab({ buyer: BOOK.reseller });
    expect(await other.checkAgain()).toEqual({ status: "pending", txHash: null });
    expect(b.relay.posts).toHaveLength(1);
  });

  it("that did run isn't paid for again from another checkout of the item, started at the same moment: that one is refused before it signs", async () => {
    const cart = await browser({ mint: true });
    cart.relay.fate = "lostAnswer";
    await cart.pay();
    vi.stubGlobal("localStorage", cart.storage);
    const buyNow = await browser({ mint: true });
    buyNow.deps.unansweredElsewhere = (lineIds) => unansweredElsewhere(BOOK.buyer, lineIds, buyNow.store.getSnapshot().checkout);
    expect(buyNow.store.getSnapshot().checkout!.id).toBe(cart.store.getSnapshot().checkout!.id);
    expect(await buyNow.pay()).toMatchObject({ status: "failed", failure: { kind: "refused", message: UNANSWERED_ELSEWHERE } });
    expect(buyNow.signatures()).toBe(0);
    expect(buyNow.relay.posts).toEqual([]);
  });

  describe("with the cart open in two tabs", () => {
    it("the other tab finds the payment and starts none of its own, even with a checkout started before", async () => {
      const b = await browser();
      const other = b.tab();
      later(1);
      other.store.startCheckout(b.groups);
      b.relay.fate = "lostRequest";
      await b.pay();
      expect(await b.pay(other)).toEqual({ status: "skipped", reason: AFTER_PENDING });
      expect(other.group()).toMatchObject({ status: "submitted", payment: { data: b.relay.posts[0]!.data } });
      expect(b.signatures()).toBe(1);
    });

    it("a payment the other tab ended isn't sent again from this one's copy", async () => {
      const b = await browser({ mint: true });
      b.relay.fate = "lostRequest";
      await b.pay();
      const other = b.tab();
      later(2 * MINUTE);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toMatchObject({ status: "failed" });
      b.store.replaceCheckout(null);
      b.relay.fate = "answer";
      const posts = b.relay.posts.length;
      expect(await other.checkAgain()).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
      expect(b.relay.posts).toHaveLength(posts);
      expect(other.store.getSnapshot().checkout).toBeNull();
      expect(b.nonce()).toBe(0n);
    });

    /** Another tab's check of `b`'s payment, which waits for the account's payment lock until `free()`. */
    async function checkBeforeTheLock(b: Browser) {
      let free = () => {};
      const waiting = new Promise<void>((resolve) => (free = resolve));
      const asked = vi.fn();
      const locks = { ...b.locks, request: async (...args: Parameters<LockManager["request"]>) => (asked(), await waiting, b.locks.request(...args)) } as unknown as LockManager;
      const other = b.tab({ locks });
      const result = other.checkAgain();
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      return { ...other, result: () => (free(), result) };
    }

    it("a payment the other tab saw bought, while this one waited to send it again, is bought here too", async () => {
      const b = await browser();
      b.relay.fate = "lostRequest";
      await b.pay();
      const other = await checkBeforeTheLock(b);
      b.relay.fate = "answer";
      const first = await b.checkAgain();
      expect(first).toMatchObject({ status: "confirmed" });
      const posts = b.relay.posts.length;
      expect(await other.result()).toEqual(first);
      expect(b.relay.posts).toHaveLength(posts);
    });

    it("a payment the other tab just sent again, while this one waited to, isn't ended by a refusal: that request may be on its way", async () => {
      const b = await browser({ mint: true });
      b.relay.fate = "lostRequest";
      await b.pay();
      later(2 * MINUTE);
      const other = await checkBeforeTheLock(b);
      await b.checkAgain();
      b.relay.fate = "refuse";
      expect(await other.result()).toMatchObject({ status: "pending", txHash: null });
      expect(other.group()).toMatchObject({ status: "submitted", payment: b.group().payment });
    });

    it("a payment the other tab found the transaction of is followed by it, not sent again", async () => {
      const b = await browser();
      b.relay.mines = false;
      b.relay.fate = "lostAnswer";
      await b.pay();
      const other = b.tab();
      b.relay.fate = "answer";
      await b.checkAgain();
      const posts = b.relay.posts.length;
      expect(await other.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.relay.posts).toHaveLength(posts);
    });

    describe("on a purchase that failed before", () => {
      async function failedInBoth() {
        const b = await browser({ mint: true });
        b.wallet.next = "reject";
        expect(await b.pay()).toMatchObject({ status: "failed" });
        const other = b.tab();
        expect(other.group()).toMatchObject({ status: "failed", attempts: 1 });
        return { b, other, signed: b.signatures() };
      }

      it("the one that starts it again second takes the first one's payment, and signs nothing", async () => {
        const { b, other, signed } = await failedInBoth();
        b.relay.mines = false;
        expect(await b.pay()).toMatchObject({ status: "pending" });
        expect(await b.pay(other)).toEqual({ status: "skipped", reason: AFTER_PENDING });
        expect(other.group()).toEqual(b.group());
        expect(b.signatures()).toBe(signed + 1);
      });

      it("the second buys nothing once the first bought it, its checkout and its lines gone or not", async () => {
        const { b, other, signed } = await failedInBoth();
        const third = b.tab();
        expect(await b.pay()).toMatchObject({ status: "confirmed" });
        expect(await b.pay(other)).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
        expect(other.group()).toMatchObject({ status: "confirmed" });
        b.store.removeLines(b.group().lineIds);
        b.store.replaceCheckout(null);
        expect(await b.pay(third)).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
        expect(third.store.getSnapshot()).toMatchObject({ lines: [], checkout: null });
        expect(b.signatures()).toBe(signed + 1);
        expect(b.nonce()).toBe(1n);
      });
    });

    it("a purchase the other tab made while this one was signing stops it before it is sent", async () => {
      const b = await browser({ mint: true });
      const other = b.tab();
      const asked = b.wallet.request.bind(b.wallet);
      b.wallet.request = async (args) => {
        const answer = await asked(args);
        if (args.method === "eth_signTypedData_v4") other.store.clear();
        return answer;
      };
      expect(await b.pay()).toMatchObject({ status: "failed", failure: { message: expect.stringContaining("Another tab changed this cart") } });
      expect(b.relay.posts).toEqual([]);
    });

    it("the other tab's cart changes leave the payment's record", async () => {
      const b = await browser();
      const other = createOther(b);
      b.relay.fate = "lostRequest";
      await b.pay();
      other.clear();
      b.relay.fate = "answer";
      expect(await b.tab().checkAgain()).toMatchObject({ status: "confirmed" });
      expect(sentOnePayment(b)).toBe(true);
    });

    it("one pays at a time", async () => {
      const b = await browser();
      const other = b.tab();
      other.store.startCheckout(b.groups);
      let release = () => {};
      void b.locks.request(manaPaymentLock(BOOK.buyer), () => new Promise<void>((r) => (release = r)));
      expect(await b.pay(other)).toMatchObject({ status: "failed", failure: { kind: "refused", message: expect.stringContaining("Another tab") } });
      release();
      expect(b.signatures()).toBe(0);
      expect(b.relay.posts).toHaveLength(0);
    });

    it("isn't sent again while another tab holds the account's payments", async () => {
      const b = await browser();
      b.relay.fate = "lostRequest";
      await b.pay();
      b.relay.fate = "answer";
      let release = () => {};
      void b.locks.request(manaPaymentLock(BOOK.buyer), () => new Promise<void>((r) => (release = r)));
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: null });
      release();
      expect(b.relay.posts).toHaveLength(1);
    });
  });

  describe("whose transaction has no receipt", () => {
    /** The payment went out in the relay's first transaction, which isn't mined. */
    async function unconfirmed(opts: Parameters<typeof browser>[0] = {}) {
      const b = await browser(opts);
      b.relay.mines = false;
      expect(await b.pay()).toEqual({ status: "pending", txHash: hashOf(1) });
      return b;
    }

    it("goes out again as the same bytes when the buyer checks again, and ends bought: one payment, one signature", async () => {
      const b = await unconfirmed();
      later(16 * MINUTE);
      b.relay.mines = true;
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(2) });
      expect(b.group()).toMatchObject({ status: "confirmed", txHash: hashOf(2) });
      expect(sentOnePayment(b)).toBe(true);
      expect(b.nonce()).toBe(1n);
      expect(b.signatures()).toBe(1);
    });

    it("goes out once for each check, and not at all from a page only following it", async () => {
      const b = await unconfirmed();
      later(16 * MINUTE);
      expect(await b.tab({ review: NO_REVIEW }).checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.relay.posts).toHaveLength(1);
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      expect(b.relay.posts).toHaveLength(2);
      expect(await b.pay()).toMatchObject({ status: "skipped" });
    });

    it("isn't sent again where the browser can't prove no other tab is paying", async () => {
      const b = await unconfirmed();
      later(16 * MINUTE);
      expect(await b.tab({ locks: null }).checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.relay.posts).toHaveLength(1);
    });

    it("answered with the same transaction, is still in one: its revert ends it", async () => {
      const b = await unconfirmed({ mint: true });
      later(10 * MINUTE);
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.group()).toMatchObject({ status: "pending", payment: { firstSentAt: START, unansweredAt: START } });
      b.chain.receipts.set(hashOf(1), "reverted");
      expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      expect(b.relay.posts).toHaveLength(2);
    });

    it("confirms by a late receipt, and sends nothing", async () => {
      const b = await unconfirmed();
      later(16 * MINUTE);
      b.relay.mine(1);
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
      expect(b.relay.posts).toHaveLength(1);
    });

    it.each(["reverted", "never shows"])("ends bought when the first transaction ran after it was sent again, and the second %s", async (second) => {
      const b = await unconfirmed({ mint: true });
      later(16 * MINUTE);
      await b.checkAgain();
      b.relay.mine(1);
      if (second === "reverted") b.chain.receipts.set(hashOf(2), "reverted");
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
      expect(b.nonce()).toBe(1n);
    });

    it("in a second transaction that reverted with the nonce unused, stays pending, even when this clock was set back: the first may still run", async () => {
      const b = await unconfirmed({ mint: true });
      later(12 * MINUTE);
      b.deps.ctx.fetchImpl = (async (url: string, init?: RequestInit) => {
        later(4 * MINUTE);
        const answer = await b.relay.fetchImpl(url, init);
        later(-4 * MINUTE);
        return answer;
      }) as typeof fetch;
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      b.chain.receipts.set(hashOf(2), "reverted");
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2), wait: MAY_STILL_RUN });
      expect(b.group().status).toBe("pending");
      b.relay.mine(1);
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
    });

    describe("reverted in its second transaction, with the nonce unused", () => {
      async function revertedTwice() {
        const b = await unconfirmed({ mint: true });
        later(16 * MINUTE);
        expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
        b.chain.receipts.set(hashOf(2), "reverted");
        later(16 * MINUTE);
        return b;
      }

      it("goes out once more when the buyer checks again, and ends bought: one payment, one signature", async () => {
        const b = await revertedTwice();
        b.relay.mines = true;
        expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(3) });
        expect(b.relay.posts).toHaveLength(3);
        expect(new Set(b.relay.posts.map((p) => p.data)).size).toBe(1);
        expect(b.nonce()).toBe(1n);
        expect(b.signatures()).toBe(1);
      });

      it("isn't sent by a page only following it, which says that it may still go through", async () => {
        const b = await revertedTwice();
        expect(await b.tab({ review: NO_REVIEW }).checkAgain()).toEqual({ status: "pending", txHash: hashOf(2), wait: MAY_STILL_RUN });
        expect(b.relay.posts).toHaveLength(2);
      });

      it("ends not bought once the relay refuses it over a day after it was sent, and the buyer can pay again", async () => {
        const b = await revertedTwice();
        b.relay.fate = "refuse";
        expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2), wait: MAY_STILL_RUN });
        later(25 * HOUR);
        expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted", message: expect.stringContaining("Nothing was bought") } });
        expect(b.group()).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
        Object.assign(b.relay, { fate: "answer", mines: true });
        expect(await b.pay()).toMatchObject({ status: "confirmed" });
        expect(b.nonce()).toBe(1n);
      });

      it("ended and paid for again by another tab, isn't written back from this one's copy", async () => {
        const b = await revertedTwice();
        const stale = b.tab();
        b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
        expect(await b.checkAgain()).toMatchObject({ status: "failed" });
        b.store.removeLines(b.group().lineIds);
        b.store.replaceCheckout(null);
        expect(await stale.checkAgain()).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
        expect(b.tab().store.getSnapshot()).toMatchObject({ lines: [], checkout: null });
      });

      it.each<[string, (b: Awaited<ReturnType<typeof revertedTwice>>) => void]>([
        ["the nonce can't be read", (b) => void (b.chain.call = async () => Promise.reject(new Error("RPC down")))],
        ["the relay only says to wait", (b) => void (b.relay.fate = "throttle")],
        ["the relay doesn't answer", (b) => void (b.relay.fate = "lostRequest")],
      ])("stays pending a day later while %s", async (_case, change) => {
        const b = await revertedTwice();
        b.relay.fate = "refuse";
        later(25 * HOUR);
        change(b);
        const tab = b.tab({ relayerUrl: `https://reverted-${b.relay.fate}.test/transactions-api/v1` });
        expect(await tab.checkAgain()).toMatchObject({ status: "pending", txHash: hashOf(2) });
        expect(tab.group().status).toBe("pending");
      });
    });

    it.each([NO_REVIEW, undefined])("ends not bought when another call spent its nonce, sends nothing, and the buyer can pay again", async (review) => {
      const b = await unconfirmed({ mint: true });
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      expect(await b.tab(review && { review }).checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted", message: expect.stringContaining("took its place") } });
      expect(b.relay.posts).toHaveLength(1);
      const next = b.tab();
      expect(next.group()).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      later(25 * HOUR);
      b.relay.mines = true;
      expect(await b.pay(next)).toMatchObject({ status: "confirmed" });
      expect(b.signatures()).toBe(2);
    });

    it("ends not bought once its listing is over with the nonce unused, and sends nothing", async () => {
      const b = await unconfirmed({ endsAt: START + HOUR });
      later(HOUR + 30 * MINUTE);
      expect(await b.tab({ review: NO_REVIEW }).checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      later(HOUR);
      expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted", message: expect.stringContaining("listing ended") } });
      expect(b.group().status).toBe("failed");
      expect(b.relay.posts).toHaveLength(1);
    });

    it.each([16 * MINUTE, 25 * HOUR])("stays pending when the relay refuses it %i ms later: it was sent before", async (wait) => {
      const b = await unconfirmed({ mint: true });
      later(wait);
      b.relay.fate = "refuse";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.relay.posts).toHaveLength(2);
      expect(b.group()).toMatchObject({ status: "pending", txHash: hashOf(1), payment: { firstSentAt: START, unansweredAt: START } });
      expect(await b.pay()).toMatchObject({ status: "skipped" });
      b.relay.mine(1);
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
    });

    it("stays pending when the relay only says to wait, and tells the buyer", async () => {
      const b = await unconfirmed({ mint: true });
      b.relay.fate = "throttle";
      const tab = b.tab({ relayerUrl: "https://throttled-hash.test/transactions-api/v1" });
      expect(await tab.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1), wait: expect.stringContaining("Too many fee-free requests") });
      expect(tab.group()).toMatchObject({ status: "pending", payment: { unansweredAt: START } });
    });

    it("sent again with that answer lost, isn't ended by the first one's revert", async () => {
      const b = await unconfirmed({ mint: true });
      later(16 * MINUTE);
      b.relay.fate = "lostAnswer";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      b.chain.receipts.set(hashOf(1), "reverted");
      expect(await b.tab({ review: NO_REVIEW }).checkAgain()).toEqual({ status: "pending", txHash: hashOf(1), wait: MAY_STILL_RUN });
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
      b.relay.mine(2);
      expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(2) });
      expect(b.nonce()).toBe(1n);
    });

    it("stays pending while the chain can't be read and the relay doesn't answer", async () => {
      const b = await unconfirmed();
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      b.evidence.finalized = async () => {
        throw new Error("RPC down");
      };
      b.relay.fate = "lostRequest";
      expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
      expect(b.group().status).toBe("pending");
    });

    it("sent by the buyer's own wallet, stays pending and sends nothing, whatever spent the nonce", async () => {
      const b = await browser({ session: web3() });
      b.relay.fate = "refuse";
      b.deps.ctx.payFee = async () => b.wallet;
      const paid = await b.pay();
      expect(b.wallet.sent).toHaveLength(1);
      expect(paid).toEqual({ status: "pending", txHash: expect.stringMatching(/^0x/) });
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      expect(await b.checkAgain()).toEqual(paid);
      expect(b.relay.posts).toHaveLength(1);
    });

    describe("with the cart open in two tabs", () => {
      it("isn't ended by the first one's revert in a tab that didn't see it sent again", async () => {
        const b = await unconfirmed({ mint: true });
        const other = b.tab();
        later(16 * MINUTE);
        expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
        b.chain.receipts.set(hashOf(1), "reverted");
        expect(await other.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
        expect(other.group()).toEqual(b.group());
        b.relay.mine(2);
        expect(await other.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(2) });
      });

      it("isn't ended by a revert while another tab may be sending it again", async () => {
        const b = await unconfirmed({ mint: true });
        b.chain.receipts.set(hashOf(1), "reverted");
        let release = () => {};
        void b.locks.request(manaPaymentLock(BOOK.buyer), () => new Promise<void>((r) => (release = r)));
        expect(await b.checkAgain()).toEqual({ status: "pending", txHash: hashOf(1) });
        expect(b.group().status).toBe("pending");
        release();
        expect(await b.checkAgain()).toMatchObject({ status: "failed", failure: { kind: "reverted" } });
      });

      it("is followed, not sent again, in the transaction the other tab just sent it in", async () => {
        const b = await unconfirmed();
        const other = b.tab();
        later(16 * MINUTE);
        await b.checkAgain();
        expect(await other.checkAgain()).toEqual({ status: "pending", txHash: hashOf(2) });
        expect(b.relay.posts).toHaveLength(2);
      });

      it("ended and paid for again by the other tab, isn't paid for from this one's copy", async () => {
        const b = await unconfirmed({ mint: true });
        const stale = b.tab();
        b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
        expect(await b.checkAgain()).toMatchObject({ status: "failed" });
        later(25 * HOUR);
        b.relay.mines = true;
        expect(await b.pay()).toMatchObject({ status: "confirmed" });
        b.store.removeLines(b.group().lineIds);
        b.store.replaceCheckout(null);
        expect(await stale.checkAgain()).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
        expect(b.tab().store.getSnapshot()).toMatchObject({ lines: [], checkout: null });
        expect(await b.pay(stale)).toMatchObject({ status: "skipped" });
        expect(b.relay.posts).toHaveLength(2);
        expect(b.signatures()).toBe(2);
      });

      it.each<["answer" | "refuse", number]>([["answer", 16 * MINUTE], ["refuse", 25 * HOUR]])("finished by the other tab while it is sent again, isn't written back (%s)", async (fate, wait) => {
        const b = await unconfirmed({ mint: true });
        const other = b.tab();
        later(wait);
        b.relay.fate = fate;
        b.deps.ctx.fetchImpl = (async (url: string, init?: RequestInit) => {
          const answer = await b.relay.fetchImpl(url, init);
          b.relay.mine(1);
          expect(await other.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
          other.store.removeLines(other.group().lineIds);
          other.store.replaceCheckout(null);
          return answer;
        }) as typeof fetch;
        expect(await b.checkAgain()).toMatchObject({ status: "pending", txHash: hashOf(1) });
        expect(b.relay.posts).toHaveLength(2);
        expect(b.tab().store.getSnapshot()).toMatchObject({ lines: [], checkout: null });
      });

      describe("confirmed by its receipt", () => {
        it("is told by both tabs, though one closed it first: each shows its receipt", async () => {
          const b = await unconfirmed();
          const other = b.tab();
          b.relay.mine(1);
          expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
          b.store.removeLines(b.group().lineIds);
          b.store.replaceCheckout(null);
          expect(await other.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
          expect(other.group()).toMatchObject({ status: "confirmed" });
        });

        it("leaves the other tab's later checkout, which may have been sent too", async () => {
          const b = await unconfirmed();
          const stale = b.tab();
          b.relay.mine(1);
          await b.checkAgain();
          const { keyId } = b.store.startCheckout(b.groups).groups[0]!;
          b.store.dispatch(keyId, { type: "authorize" });
          b.store.dispatch(keyId, { type: "failed", failure: { kind: "rejected", message: "refused", maybeSent: true } });
          const later = b.store.getSnapshot().checkout;
          expect(await stale.checkAgain()).toMatchObject({ status: "skipped" });
          expect(b.tab().store.getSnapshot().checkout).toEqual(later);
        });

        it("is kept by a page that couldn't save it, whose storage holds an older copy", async () => {
          const storage = memoryStorage();
          const b = await unconfirmed({ storage });
          const { setItem } = storage;
          storage.setItem = () => {
            throw new DOMException("full", "QuotaExceededError");
          };
          b.relay.mine(1);
          expect(await b.checkAgain()).toEqual({ status: "confirmed", txHash: hashOf(1) });
          storage.setItem = setItem;
          b.store.takeMoved();
          expect(b.group()).toMatchObject({ status: "confirmed" });
        });
      });

      it("ended by the other tab, isn't sent again from this one's copy", async () => {
        const b = await unconfirmed({ mint: true });
        const other = b.tab();
        b.chain.receipts.set(hashOf(1), "reverted");
        expect(await b.checkAgain()).toMatchObject({ status: "failed" });
        b.store.replaceCheckout(null);
        b.chain.receipts.delete(hashOf(1));
        later(16 * MINUTE);
        expect(await other.checkAgain()).toEqual({ status: "skipped", reason: CHANGED_ELSEWHERE });
        expect(b.relay.posts).toHaveLength(1);
        expect(other.store.getSnapshot().checkout).toBeNull();
      });
    });
  });

  it("a web3 wallet isn't asked to send its own transaction for a payment that ended while the relay refused it", async () => {
    const b = await browser({ session: web3() });
    b.relay.fate = "refuse";
    b.deps.ctx.fetchImpl = (async (url: string, init?: RequestInit) => {
      const answer = await b.relay.fetchImpl(url, init);
      b.evidence.execute(b.venue, BOOK.buyer, "0xbeef", `0x${"a2".repeat(32)}`);
      expect(await b.checkAgain()).toMatchObject({ status: "failed" });
      return answer;
    }) as typeof fetch;
    expect(await b.pay()).toMatchObject({ status: "failed" });
    expect(b.wallet.sent).toHaveLength(0);
  });

  it("a web3 wallet that sends its own transaction instead lets the relayed payment go first, so it can't be sent again", async () => {
    const b = await browser({ session: web3() });
    b.relay.fate = "refuse";
    b.deps.ctx.payFee = async () => b.wallet;
    let kept: unknown = "unread";
    const asked = b.wallet.request.bind(b.wallet);
    b.wallet.request = async (args) => {
      if (args.method === "eth_sendTransaction") kept = (JSON.parse(b.storage.getItem(CHECKOUT_KEY_PREFIX + BOOK.buyer)!) as { groups: { payment?: unknown }[] }).groups[0]!.payment;
      return asked(args);
    };
    await b.pay();
    expect(b.wallet.sent).toHaveLength(1);
    expect(kept).toBeUndefined();
    b.relay.fate = "answer";
    await b.checkAgain();
    expect(b.relay.posts).toHaveLength(1);
  });
});

/** Another tab that has the cart open and no checkout of its own. */
function createOther(b: Browser): CartStore {
  const checkout = b.store.getSnapshot().checkout;
  b.store.replaceCheckout(null);
  const other = b.tab().store;
  b.store.replaceCheckout(checkout);
  return other;
}
