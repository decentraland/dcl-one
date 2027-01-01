import type { Frame } from "playwright-core";
import { formatEther, parseEther, toHex, type Hex } from "viem";
import { AMOY_CREDITS_MANAGER, AMOY_DISCOUNTS } from "./contracts.mts";
import { cents, CREDIT, issued, type Cents, type Issued } from "./credits.mts";
import type { Person } from "./scenarios.mts";
import { AMOY } from "./places.mts";
import { shopApi } from "./shop.mts";
import { assets, callIn, type Asked } from "./asked.mts";
import { couponData } from "./settlement.mts";
import { A_PART, buysWithCredits, rootOf } from "./stops.mts";

export type Card = { name: string; credits: number; contract: string; itemId: string; price: string;
  trade?: { id: string; signature: string; signer: string; currency: "MANA" | "dollars"; beneficiary: string } };
export type Row = { category: string; contractAddress: string; itemId: string; name: string; priceCredits: number; manaWei?: string | null;
  available: number; listingType: string; acquisition?: string; chainId: number; tradeId?: string | null; coupon?: unknown };

export function storeItem(rows: Row[], kind: string, name: string, credits: number): Card | undefined {
  const matches = rows.filter(r => r.name === name && r.priceCredits === credits && r.category === kind);
  const r = matches[0];
  if (!r || matches.length !== 1 || r.chainId !== AMOY.chain.id || r.listingType !== "primary" || r.tradeId || r.coupon ||
      r.acquisition !== "store" || !(r.available > 0) || !r.manaWei || BigInt(r.manaWei) <= 0n) return;
  return { name, credits, contract: r.contractAddress.toLowerCase(), itemId: r.itemId, price: formatEther(BigInt(r.manaWei)) };
}

type Sale = { id: string; chainId: number; contract: string; signature: string; signer: string;
  sent: { assetType: number; contractAddress: string; itemId: string }[];
  received: { assetType: number; contractAddress: string; amount: string; beneficiary: string }[] };

export async function cardFor(sites: string, r: Row): Promise<Card | undefined> {
  if (!r.tradeId) return storeItem([r], r.category, r.name, r.priceCredits);
  if (r.chainId !== AMOY.chain.id || r.listingType !== "primary" || !(r.available > 0) || r.coupon) return;
  const sale = (await shopApi<{ data?: Sale }>(sites, "trades/" + encodeURIComponent(r.tradeId)))?.data;
  if (!sale || sale.id !== r.tradeId || sale.chainId !== AMOY.chain.id || sale.contract.toLowerCase() !== AMOY.marketplace ||
      !sale.signature || sale.sent.length !== 1 || sale.received.length !== 1) return;
  const item = sale.sent[0]!, fee = sale.received[0]!;
  if (Number(item.assetType) !== 4 || item.contractAddress.toLowerCase() !== r.contractAddress.toLowerCase() ||
      String(item.itemId) !== r.itemId || fee.contractAddress.toLowerCase() !== AMOY.mana || ![1, 2].includes(Number(fee.assetType)) ||
      !(BigInt(fee.amount) > 0n)) return;
  const currency = Number(fee.assetType) === 2 ? "dollars" : "MANA";
  if (currency === "dollars" && BigInt(fee.amount) !== BigInt(cents(r.priceCredits)) * 10n ** 16n) return;
  return { name: r.name, credits: r.priceCredits, contract: r.contractAddress.toLowerCase(), itemId: r.itemId, price: formatEther(BigInt(fee.amount)),
    trade: { id: sale.id, signature: sale.signature, signer: sale.signer, currency, beneficiary: fee.beneficiary } };
}

export function sameCredits(before: Cents, after: Cents) {
  if (before.free !== after.free || before.held !== after.held)
    throw new Error(`The server showed ${before.free / CREDIT} free and ${before.held / CREDIT} held before, then ${after.free / CREDIT} free and ${after.held / CREDIT} held`);
}

export function checkLine(card: Card, body: unknown) {
  type Line = { contractAddress: string; itemId: string; usdPriceCents: number; tradeId?: string };
  const items = (body as { items?: Line[] } | null)?.items;
  const line = items?.[0];
  if (!Array.isArray(items) || items.length !== 1 || !line || line.contractAddress?.toLowerCase() !== card.contract ||
      line.itemId !== card.itemId || line.tradeId !== card.trade?.id || !Number.isSafeInteger(line.usdPriceCents) ||
      Math.ceil(line.usdPriceCents / CREDIT) !== card.credits ||
      Object.keys(line).some(k => !["contractAddress", "itemId", "usdPriceCents", "tradeId"].includes(k)))
    throw new Error("The Credits request differs from the selected item or price");
  return line;
}

const same = (v: string | undefined, expected: string) => !!v && v.toLowerCase() === expected.toLowerCase();

/** A creator's discount, by its signature: what the buyer pays, and the percentage taken off. */
export type Discount = { credits: number; pct: number; signature?: string };

export function checkPurchase(asked: Asked, buyer: string, card: Card, hold?: Issued, discount?: Discount) {
  const credits = discount?.credits ?? card.credits;
  const fail = () => new Error(`The wallet was asked ${asked.what}. Expected one ${card.name} for ${credits} Credits and no MANA`);
  if (asked.by?.chain !== AMOY.chain.id || !same(asked.by.from, buyer) || !asked.what.endsWith("with a signature") ||
      !same(asked.contract, AMOY_CREDITS_MANAGER) || asked.call?.name !== "useCredits" ||
      // The page can ask again for the same credit when an answer is late, and then has it twice.
      !asked.credits?.[0] || !asked.credits.every(g => g && g.salt === asked.credits![0]!.salt && g.signature === asked.credits![0]!.signature)) throw fail();
  if (discount && (!card.trade || !hold)) throw fail();
  if (!card.trade) return buysWithCredits(buyer, [{ item: card, price: card.price }], () => card.credits)(asked);
  const given = asked.credits[0];
  const args = asked.call.args[0] as { credits: { value: bigint; expiresAt: bigint; salt: string }[]; creditsSignatures: string[];
    externalCall: { target: string; selector: string; data: string }; maxCreditedValue: bigint; maxUncreditedValue: bigint; customExternalCallSignature: string };
  const one = args.credits[0], ext = args.externalCall;
  if (!given || given.cents !== cents(credits) || !one || args.credits.length !== 1 || args.creditsSignatures.length !== 1 ||
      !same(one.salt, given.salt) || one.value !== given.value || one.expiresAt !== given.expires || !same(args.creditsSignatures[0], given.signature) ||
      args.maxUncreditedValue !== 0n || args.maxCreditedValue !== given.most || (!hold && given.most !== parseEther(card.price)) ||
      (hold && (given.most !== hold.most || given.value !== hold.value || given.signature !== hold.signature)) ||
      args.customExternalCallSignature !== "0x" || !same(ext.target, AMOY.marketplace)) throw fail();
  checkSale(callIn(ext.selector + ext.data.slice(2)), buyer, card, discount);
  return hold ? "One checked Credits purchase" : `A declined one ${card.name} at ${credits} Credits. No MANA requested`;
}

export function checkSale(call: Asked["call"] | null, buyer: string, card: Card, discount?: Discount) {
  const fail = () => new Error("The signed sale differs from the selected item, price or beneficiary");
  if (call?.name !== (discount ? "acceptWithCoupon" : "accept") || !card.trade) throw fail();
  if (discount) {
    const coupons = call.args[1] as { signature: string; couponAddress: string; data: Hex }[], coupon = coupons[0];
    if (coupons.length !== 1 || !coupon || !discount.signature || !same(coupon.signature, discount.signature) || !same(coupon.couponAddress, AMOY_DISCOUNTS)) throw fail();
    const { discountType, discount: off, root } = couponData(coupon.data);
    if (discountType !== A_PART || off !== BigInt(discount.pct * 10_000) || !same(root, rootOf(card.contract))) throw fail();
  }
  const sales = call.args[0] as { signer: string; signature: string; sent: unknown; received: unknown }[];
  const sale = sales[0];
  if (!sale || sales.length !== 1 || !same(sale.signature, card.trade.signature) || !same(sale.signer, card.trade.signer)) throw fail();
  const sent = assets(sale.sent, AMOY), received = assets(sale.received, AMOY);
  if (sent.length !== 1 || sent[0]?.kind !== "item" || sent[0].contract !== card.contract || String(sent[0].value) !== card.itemId ||
      !same(sent[0].to, buyer) || received.length !== 1 || received[0]?.kind !== card.trade.currency ||
      received[0].value !== parseEther(card.price) || !same(received[0].to, card.trade.beneficiary || buyer)) throw fail();
}

type Post = { path: string; probe: boolean; body?: unknown };
type World = Window & { __worldPayment(post: Post): Promise<unknown> };

/** No payment fetch is handed to the service worker. Context routing remains behind this for other transports. */
export function interceptPayments(origin: string) {
  const request = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (["OPTIONS", "HEAD", "GET"].includes(method) ||
        !/\/(?:credit-authorizations|credits|pack-orders|transactions|payment-intents)(?:\/|$)/i.test(url.pathname))
      return request(input, init);
    const req = new Request(input instanceof Request ? input : url, init);
    const probe = req.signal.aborted && req.headers.get("x-journey-check") === "blocked";
    const path = url.origin === origin && method === "POST" && !url.search ? url.pathname : "";
    const body = probe ? undefined : await req.json().catch(() => null);
    const answer = await (window as unknown as World).__worldPayment({ path, probe, body });
    if (answer === null) throw new TypeError("Payment blocked");
    return Response.json(answer);
  };
}

export async function proveBlock(frame: Frame) {
  // A browser with no interceptor would reject the already aborted request before network I/O.
  await frame.evaluate(async () => {
    for (const path of ["credit-authorizations", "credit-authorizations/batch", "credit-authorizations/cancel",
      "credit-authorizations/submitted", "pack-orders", "packs/1/payment-intents", "transactions"]) {
      const result = await fetch(new URL("/shop-api/v1/" + path, location.href), { method: "POST", signal: AbortSignal.abort(), headers: { "x-journey-check": "blocked" } });
      if ((await result.json()).blocked !== path) throw new Error("Missing payment block for " + path);
    }
  });
}

export async function worldGuard(a: Person, origin: string) {
  if (!a.wallet.holds || a.wallet.standIn || a.wallet.localPurchase) throw new Error("A needs a held wallet with no signing exception");
  let next: Card | undefined;
  const salts = new Set<string>();
  const state = { reservations: 0, releases: 0, stage(card: Card) { next = card; } };
  await a.context.exposeBinding("__worldPayment", ({ page, frame }, { path, probe, body }: Post) => {
    const deny = () => { a.cut.push("unexpected in-world payment request"); return null; };
    if (page !== a.page || new URL(frame.url()).origin !== origin) return deny();
    if (probe) return { blocked: path.slice("/shop-api/v1/".length) };
    if (frame !== page.mainFrame() || !a.wallet.holds) return deny();
    const prefix = "/shop-api/v1/credit-authorizations";
    try {
      if (path === prefix + "/cancel") {
        const ids = (body as { salts: string[] }).salts;
        if (!Array.isArray(ids) || ids.length !== 1 || !salts.delete(ids[0]!)) return deny();
        state.releases++;
        return { released: 1, retired: 0, spendableAtSeconds: null };
      }
      const source = body as { source?: string; shopSurface?: string; shopCheckout?: string };
      if (!next || path !== prefix + "/batch" || source.source !== "client" || source.shopSurface !== "in_world" ||
          (source.shopCheckout != null && source.shopCheckout !== "buy_now")) return deny();
      const card = next;
      next = undefined;
      const line = checkLine(card, body);
      const wei = String(parseEther(card.price));
      const credit = { id: toHex(crypto.getRandomValues(new Uint8Array(32))), amount: wei, availableAmount: wei,
        expiresAt: Math.floor(Date.now() / 1000) + 300, signature: toHex(0, { size: 65 }), contract: AMOY_CREDITS_MANAGER };
      const json = { credit, maxCreditedValue: wei, usdCents: cents(card.credits), oracleRate: "0", lines: [line] };
      a.wallet.credits.push(Promise.resolve(issued(body, json)));
      salts.add(credit.id);
      state.reservations++;
      return json;
    } catch { return deny(); }
  });
  await a.context.addInitScript(interceptPayments, origin);
  return state;
}
