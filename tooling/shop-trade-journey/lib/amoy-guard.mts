import { timeoutHash } from "./actor.mts";
import { keccak256, verifyTypedData, type Hex } from "viem";
import { contracts, judge, relayData, same, type Fields } from "./amoy-intent.mts";
import { cardCase, Refused, limits, requireAmoy as need, type Action } from "./amoy-limits.mts";
import { digest, type monitor, type Pins } from "./amoy-chain.mts";
import { centsIn, issued, type Issued } from "./credits.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { tradeId } from "./amoy-book.mts";
import { chargesNobody } from "./card.mts";

export const routes = {
  sign: "/internal/thirdweb-sign", relay: "/transactions-api/v1/transactions", trade: "/shop-api/v1/trades",
  reserve: "/shop-api/v1/credit-authorizations/batch", submitted: "/shop-api/v1/credit-authorizations/submitted",
  pack: "/shop-api/v1/pack-orders",
};
export type Reply = { status: number; body: Fields };
type Send = () => Promise<Reply>;
type Chain = ReturnType<typeof monitor>;
export type RecordAction = (action: Action, result: { at: number; hash?: Hex; received?: number; status?: string; gas?: string;
  costWei?: string; manaSpentWei?: string; nonces?: Pins["nonces"]; tokensMoved?: number; creditsCents?: number }) => void;

export function reservation(t: Pins, body: Fields, cost: number) {
  const operation = body.operationId;
  need(!operation || typeof operation === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(operation));
  need(Array.isArray(body.items) && body.items.length === t.items.length);
  let total = 0;
  const items = body.items.map((row: Fields, i) => {
    const price = row.usdPriceCents;
    need(typeof price === "number" && Number.isSafeInteger(price) && price > 0);
    total += Math.ceil(price / 10) * 10;
    return { contractAddress: t.collection, itemId: t.items[i], usdPriceCents: price };
  });
  same(body, { items, source: "website", shopCheckout: items.length === 2 ? "cart" : "buy_now",
    ...(operation ? { operationId: operation } : {}) });
  need(total === cost && total > 0 && total <= limits[t.id].credits * 10);
}

export function relayReply(reply: Reply): Hex {
  const { status, body } = reply;
  same(body, { ok: true, txHash: body.txHash });
  need(status === 200 && body.ok === true && typeof body.txHash === "string" && digest.test(body.txHash) &&
    BigInt(body.txHash) !== 0n);
  return body.txHash as Hex;
}

/** A submission that came while the windows were closing. It never left, and the run's result stands. */
export class ClosingWindows extends Error {}

// One state machine across the entire context. Only an observed receipt can advance a relay step.
export function amoyGuard(t: Pins, session: string, chain: Chain, record: RecordAction, track: (id?: string) => void, observed: (action: Action) => void,
  verify = verifyTypedData, options: { dry?: boolean; before?: (action: Action, path: string) => Promise<void> } = {}) {
  let rehearsed = false, closing = false, reason = "";
  let notifyStop!: () => void, notifyBound!: () => void;
  const stoppedAt = new Promise<void>(resolve => { notifyStop = resolve; });
  const checkoutBound = new Promise<void>(resolve => { notifyBound = resolve; });
  let judging: Promise<void> | undefined;
  let pending: Promise<void> | undefined;
  let complete: (() => void) | undefined;
  const fail = (why: string) => {
    reason ||= why;
    stopped = true;
    notifyStop();
  };
  const cap = limits[t.id];
  const card = cardCase(t.id);
  let step = 0, calls = 0, busy = false, stopped = false, armed = false;
  let order: string | undefined, granted = false;
  let pack: string | undefined, submitted = false, cost = 0, credit: Issued | undefined;
  let free: number | undefined, held: number | undefined;
  let previousHold = false;
  let hash: Hex | undefined;
  let signed: { intent: Awaited<ReturnType<typeof judge>>; signature: Hex } | undefined;
  const live = () => need(armed && !stopped);
  const current = () => cap.actions[step];
  async function submittedReply(send: Send, label: string) {
    try { return await send(); }
    catch (error) {
      if (error instanceof Refused) throw error;
      throw new Refused("no " + label + " reply for " + current());
    }
  }
  const checked = async (send: Send) => {
    live();
    const reply = await send();
    live();
    return reply;
  };

  async function handle(path: string, body: Fields, send: Send, release: () => void) {
    const action = current();
    if (path === routes.pack) {
      need(card && action === "credits" && !pack && !credit && !signed && free === 0 && held === 0 && cost > 0);
      if ("timezone" in body) need(body.timezone === Intl.DateTimeFormat().resolvedOptions().timeZone);
      same(body, { packId: "credits_usd_5", source: "website", ...("timezone" in body ? { timezone: body.timezone } : {}) });
      await chain.check();
      const reply = await checked(send);
      const url = reply.body.url;
      need([200, 201].includes(reply.status) && typeof url === "string" && chargesNobody(new URL(url)) && !new URL(url).search);
      const id = reply.body.orderId;
      need(typeof id === "string" && /^ord_[0-9a-f]{64}$/.test(id));
      order = id;
      pack = url;
      return;
    }
    if (path === routes.reserve) {
      need(action === "credits" && !credit && !signed && (!card || pack && granted) && held === 0 &&
        (free === t.freeCents || card && free === 500) && t.freeCents + (card ? 500 : 0) >= cost);
      reservation(t, body, cost);
      await chain.check();
      const reply = await checked(send);
      need(reply.status === 200 || reply.status === 201);
      const value = reply.body.credit as Fields;
      same(value.contract, AMOY_CREDITS_MANAGER);
      need(value.amount === value.availableAmount);
      credit = issued(body, reply.body);
      need(credit.cents === cost && digest.test(credit.salt) && /^0x[\da-f]{130}$/.test(credit.signature));
      return;
    }
    if (path === routes.submitted) {
      need(credit && hash && !submitted);
      same(body, { salts: [credit.salt], txHash: hash });
      submitted = true;
      need((await checked(send)).status === 200);
      return;
    }
    need(action);
    if (path === routes.sign) {
      need(!signed && (action !== "credits" || credit));
      const intent = await judge(t, action, body, session, credit, verify);
      await chain.check();
      const reply = await checked(send);
      const signature = reply.body.signature;
      need(reply.status === 200 && typeof signature === "string" && /^0x[\da-f]{130}$/i.test(signature) &&
        await verify({ ...(body.typedData as Fields), address: t.account, signature } as never));
      signed = { intent, signature: signature as Hex };
      return;
    }
    need(signed);
    const { intent, signature } = signed;
    signed = undefined;
    if (intent.publication) {
      need(path === routes.trade);
      intent.publication(signature, body);
      await chain.check();
      const reply = await checked(() => submittedReply(send, "trade publication"));
      let id: string;
      try {
        need(reply.status === 201 && reply.body.ok === true);
        id = tradeId((reply.body.data as Fields).id);
      } catch { throw new Refused("unclear trade publication reply for " + action); }
      track(id);
      t.orderHash = keccak256(signature);
      record(action, { at: Date.now() });
    } else {
      need(path === routes.relay && ++calls <= cap.calls);
      const { asset, data } = intent;
      const input = relayData(t.account, data, signature, asset === "market" || asset === "credits");
      same(body, { transactionData: { from: t.account, params: [contracts(t)[asset], input] } });
      await chain.check();
      live();
      const reply = await submittedReply(send, "relay");
      const at = Date.now();
      const candidate = reply.body?.txHash;
      const known = typeof candidate === "string" && digest.test(candidate) && BigInt(candidate) !== 0n ? candidate :
        timeoutHash(reply.status, reply.body?.message)?.toLowerCase();
      if (known && digest.test(known) && BigInt(known) !== 0n) {
        try { record(action, { at, hash: known as Hex }); }
        catch {
          console.error("Reconcile the relay transaction. Report write failed. " + known);
          throw new Refused("reconcile relay transaction");
        }
      }
      try { hash = relayReply(reply); }
      catch { throw new Refused("unclear relay reply for " + action); }
      pending = new Promise<void>(resolve => { complete = resolve; });
      release();
      const proof = await chain.receipt(hash, action, asset, input, () => record(action, { at, received: Date.now() }))
        .catch(error => { throw error instanceof Refused && error.message !== "email-amoy-refused" ? error : new Refused("receipt for " + action); });
      if (["withdraw", "accept", "resale", "remove"].includes(action)) track();
      record(action, { at, ...proof, creditsCents: credit?.cents });
    }
    step++;
    if (action === "offer" || step === cap.actions.length) observed(action);
  }
  return {
    stop(why = "unexpected request") { fail(why); },
    reason: () => reason,
    dry: !!options.dry,
    held: () => rehearsed,
    stoppedAt,
    drain: async () => { if (judging) await judging; await pending; },
    /** Waits for the call in flight and lets no other one leave. */
    async close() {
      closing = true;
      await this.drain();
    },
    bound() {
      live();
      need(card && pack && !options.dry);
      notifyBound();
    },
    async waitForCheckout(ms = 120_000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([checkoutBound, stoppedAt, new Promise<void>(resolve => {
          timer = setTimeout(() => { fail("test checkout timed out"); resolve(); }, ms);
        })]);
        live();
        need(card && pack && !options.dry);
      } finally { clearTimeout(timer); }
    },
    active() { return !stopped; },
    balance(body: unknown) {
      const current = centsIn(body);
      if (!armed && current.held > 0) previousHold = true;
      free = current.free;
      held = current.held;
    },
    earlierHold: () => previousHold,
    ready() { return free === t.freeCents && held === 0; },
    arm() {
      need(!armed && !stopped && (!cap.credits || free === t.freeCents && held === 0), "Credits balance");
      armed = true;
    },
    price(cents: number) {
      need(cap.credits && !cost && Number.isSafeInteger(cents) && cents > 0 && cents <= cap.credits * 10);
      cost = cents;
    },
    checkout() { return pack; },
    returnsTo(url: URL) {
      return !!order && url.origin === t.origin && url.pathname.startsWith("/shop/") &&
        !url.searchParams.getAll("canceled").includes("1") &&
        url.searchParams.getAll("order").length === 1 && url.searchParams.get("order") === order;
    },
    order(path: string, value: Fields) {
      need(order && path === "/shop-api/v1/pack-orders/" + order, "checkout order");
      if (value.status === "credited" && !granted) {
        need(value.creditsGranted === 50 && value.newBalance === 50);
        granted = true;
      }
    },
    async post(path: string, body: Fields, send: Send, release = () => {}) {
      let owns = false, judged: (() => void) | undefined;
      try {
        live();
        if (pending) await pending;
        live();
        if (closing) throw new ClosingWindows();
        need(!busy, "overlapping submission");
        busy = owns = true;
        judging = new Promise<void>(resolve => { judged = resolve; });
        const action = current();
        if (action && (path === routes.sign || path === routes.reserve || path === routes.pack))
          await options.before?.(action, path);
        await handle(path, body, async () => {
          live();
          if (options.dry) {
            need(path === routes.sign || path === routes.pack || path === routes.reserve);
            rehearsed = true;
            throw new Refused("judged and held");
          }
          return send();
        }, release);
        live();
      } catch (error) {
        if (error instanceof ClosingWindows) throw error;
        fail(error instanceof Refused && error.message !== "email-amoy-refused" ? error.message :
          "request shape for " + (current() ?? "completed case"));
        throw new Error("email-amoy-stopped");
      } finally {
        if (owns) {
          judged?.();
          busy = false;
          pending = undefined;
          complete?.();
          complete = undefined;
        }
      }
    },
    settled() { return free === t.freeCents + (card ? 500 : 0) - cost && held === 0; },
    finish() {
      live();
      need(!busy && !signed && calls === cap.calls && step === cap.actions.length &&
        (!cap.credits || credit && this.settled()));
      stopped = true;
    },
  };
}

export type AmoyGuard = ReturnType<typeof amoyGuard>;
