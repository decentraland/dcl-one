import { maxUint256, parseEther, type Hex } from "viem";
import { RELAY_MS } from "./actor.mts";
import type { Asked } from "./asked.mts";
import { guarded } from "./browser.mts";
import { cents, issued, type Issued } from "./credits.mts";
import { Waiting } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { emailHandlers as routeHandlers } from "./email-gate.mts";
import { checkPost, envelope, relayRoute } from "./polygon-relay.mts";
import { buysNew, STORE } from "./stops.mts";
import type { Person } from "./scenarios.mts";
import { checkLine, checkPurchase, checkSale, type Card } from "./world-guard.mts";
import { holdExpiry, worldLimits, type WorldBuy } from "./world-limits.mts";

export const venue = (card: Card) => card.trade ? AMOY.marketplace : STORE;

export function eligible(id: WorldBuy, card: Card) {
  const { currency, cap } = worldLimits[id];
  if (currency === "Credits") return Number.isSafeInteger(card.credits) && card.credits > 0 && card.credits <= cap;
  return (!card.trade || card.trade.currency === "MANA") && parseEther(card.price) >= parseEther("1") && parseEther(card.price) <= parseEther(String(cap));
}

export function mayBuy(id: WorldBuy, card: Card, mana: bigint, allowed: bigint, free: number, local: boolean) {
  if (!eligible(id, card)) throw new Error("Outside the price or currency allowed for " + id);
  if (worldLimits[id].currency === "Credits") {
    if (free < cents(card.credits)) throw new Waiting("A's Credits balance is below the price");
    return false;
  }
  const price = parseEther(card.price);
  if (mana < price) throw new Waiting("A's Polygon MANA balance is below the price");
  if (allowed < price && !local) throw new Waiting("A's Polygon MANA permission for this sale is below the price. This case never authorizes on the deployed site");
  return allowed < price;
}

const signedBy = (ask: Asked, buyer: string, token: string) => ask.what.endsWith("with a signature") &&
  ask.by?.from.toLowerCase() === buyer.toLowerCase() && ask.by.chain === AMOY.chain.id && ask.contract?.toLowerCase() === token;

export function checkApproval(ask: Asked, buyer: string, neededOnFork: boolean, spender: Hex = AMOY.marketplace) {
  const call = ask.call;
  if (!neededOnFork || !signedBy(ask, buyer, AMOY.mana) || call?.name !== "approve" ||
      String(call.args[0]).toLowerCase() !== spender || call.args[1] !== maxUint256)
    throw new Error("Unexpected MANA permission request");
  return "Unlimited MANA permission for the sale venue on the disposable fork";
}

export function checkStore(ask: Asked, buyer: string, items: { contract: string; itemId: string }[]) {
  if (!signedBy(ask, buyer, STORE) || !items.length || items.length > 2 || ask.call?.name !== "buy")
    throw new Error("Expected A's signature for one Store purchase on Amoy");
  const lines = ask.call.args[0] as { ids: bigint[]; prices: bigint[] }[];
  if (lines.some(l => !l.ids.length || l.ids.length !== l.prices.length)) throw new Error("Unexpected Store quantities");
  return buysNew(buyer, items.map(item => ({ item, price: "1" })))(ask);
}

export function checkMana(ask: Asked, buyer: string, card: Card, id: WorldBuy) {
  if (!signedBy(ask, buyer, venue(card)) || worldLimits[id].currency !== "MANA" || !eligible(id, card))
    throw new Error("Unexpected account, network, venue or MANA price");
  if (card.trade) checkSale(ask.call, buyer, card);
  else buysNew(buyer, [{ item: card, price: card.price }])(ask);
  return "One " + card.name + " for " + card.price + " MANA";
}

export function checkCredits(ask: Asked, buyer: string, card: Card, id: WorldBuy, hold?: Issued) {
  if (worldLimits[id].currency !== "Credits" || !eligible(id, card) || !hold || hold.salt !== ask.credits?.[0]?.salt ||
      hold.cents !== cents(card.credits) || hold.most <= 0n || hold.value < hold.most)
    throw new Error("The real Credits hold does not match the confirmed purchase");
  checkPurchase(ask, buyer, card, hold);
  return "One " + card.name + " for " + card.credits + " Credits";
}

const prefix = "/shop-api/v1/credit-authorizations";
type Post = NonNullable<Parameters<typeof checkPost>[2]>;

export function paymentGate(origin: string, buyer: Hex) {
  let reservation: Card | undefined, started = false, limit = 0, pending: Post | undefined;
  let calls = 0;
  let salt: string | undefined, hash: string | undefined;
  return {
    startStore() {
      if (started) throw new Error("Unexpected second purchase");
      started = true;
      limit = 1;
    },
    start(id: WorldBuy, card: Card, approve: boolean) {
      if (started || !eligible(id, card) || (approve && worldLimits[id].currency !== "MANA")) throw new Error("Unexpected purchase");
      started = true;
      if (worldLimits[id].currency === "Credits") reservation = card;
      limit = approve ? 2 : 1;
    },
    queue(post: Post) {
      if (pending || calls >= limit) throw new Error("Another relay signature was not expected");
      pending = post;
    },
    take(url: string, body: unknown) {
      if (relayRoute(origin, url, "POST", calls, limit)) {
        checkPost(body, buyer, pending);
        pending = undefined;
        calls++;
        return "relay";
      }
      const req = body as { source?: string; shopSurface?: string; shopCheckout?: string; salts?: string[]; txHash?: string };
      if (reservation && url === origin + prefix + "/batch" && req.source === "client" && req.shopSurface === "in_world" &&
          (req.shopCheckout == null || req.shopCheckout === "buy_now") &&
          Object.keys(req).every(k => ["items", "source", "shopSurface", "shopCheckout", "operationId"].includes(k))) {
        checkLine(reservation, body);
        reservation = undefined;
        return "hold";
      }
      if (salt && Array.isArray(req.salts) && req.salts.length === 1 && req.salts[0]?.toLowerCase() === salt &&
          ((url === origin + prefix + "/cancel" && !calls && Object.keys(req).length === 1) ||
           (url === origin + prefix + "/submitted" && hash && req.txHash === hash && Object.keys(req).length === 2))) {
        salt = undefined;
        return "update";
      }
      throw new Error("Unexpected payment request");
    },
    reserved(id: string) { salt = id; },
    sent(tx: string) {
      if (!/^0x[0-9a-f]{64}$/i.test(tx)) throw new Error("Relay did not return a transaction hash");
      hash = tx;
    },
    beforeRelay() { return started && calls === 0; },
    approved() { return limit === 2 && calls === 1 && !!hash; },
    complete() { return started && calls === limit && !pending && !reservation; },
  };
}

export async function protectWorldBuy(a: Person, origin: string) {
  const wallet = a.wallet;
  if (wallet.holds || wallet.localPurchase || wallet.standIn || wallet.signedMeta) throw new Error("Expected one isolated paying wallet");
  const gate = paymentGate(origin, a.address);
  let hold: Issued | undefined;
  let verify: (() => Promise<void>) | undefined;
  wallet.signedMeta = (to, call, sig, nonce, split) => gate.queue({ to, call, nonce, data: envelope(a.address, call, sig, split) });
  const handlers = routeHandlers();
  a.drainPayments = handlers.drain;
  const handle = guarded(async route => {
    const req = route.request();
    if (["GET", "HEAD", "OPTIONS"].includes(req.method())) return route.fallback();
    try {
      if (req.method() !== "POST" || req.frame() !== a.page.mainFrame() || new URL(req.frame().url()).origin !== origin ||
          req.redirectedFrom() || a.cut.length) throw new Error();
      const body = req.postDataJSON();
      const kind = gate.take(req.url(), body);
      const received = kind === "relay" ? a.relayReply!(req) : undefined;
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS });
      if (response.status() >= 300 && response.status() < 400) throw new Error();
      if (response.ok() && kind === "hold") {
        hold = issued(body, await response.json());
        gate.reserved(hold.salt);
        if (!verify) throw new Error();
        await verify();
      }
      if (received) {
        const reply = await response.json().catch(() => null);
        if (response.ok()) gate.sent(reply?.txHash);
        received(response.status(), reply);
      }
      await route.fulfill({ response });
    } catch {
      a.cut.push("a failed or unexpected in-world payment request");
      await route.abort();
    }
  });
  await a.context.route(url => /\/(?:transactions|trades|rentals-listings|coupons|credits|credit-authorizations|pack-orders|payment-intents)(?:\/|$)/i.test(url.pathname),
    route => handlers.track(handle(route)));
  return { ...gate, expiry: () => hold && gate.beforeRelay() ? holdExpiry + " Authorization expires at " + new Date(Number(hold.expires) * 1000).toISOString() : undefined, hold: () => hold, verifyHold(check: () => Promise<void>) { verify = check; } };
}
