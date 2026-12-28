// What a wallet should be asked for at the point where a run that sends nothing ends. Each checks the request against what
// the screen promised, and throws when it is another one, or for another price, token or contract.
import { parseEther } from "viem";
import { assets, contractName, onAmoy, type Asked, type Asset } from "./asked.mts";
import { AMOY_COLLECTION_FACTORY, AMOY_COLLECTION_MANAGER, AMOY_FORWARDER, AMOY_MANA } from "./contracts.mts";
import type { Maybe, Stops } from "./evidence.mts";
import type { Item, Token } from "./shop.mts";

export const MARKETPLACE = "0x36fd1434a6c4b8ade80c9847c1d15033ce34488c";
export const STORE = "0xe36abc9ec616c83caaa386541380829106149d68";

const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
/** A request that passed: what it was, for the report. */
const ends = (asked: Asked) => `The wallet is asked ${asked.what}, and declines`;
function must(so: boolean, asked: Asked, wanted: string): void {
  onAmoy(asked);
  if (!so) throw new Error(`the wallet was asked ${asked.what}, and it should be asked ${wanted}`);
}
const called = (asked: Asked, name: string, contract: string) => asked.call?.name === name && same(asked.contract, contract);

/** `gas`: the wallet's own transaction, or, without it, a signature that the relay takes and pays for. */
const paidBy = (asked: Asked, gas: boolean) => asked.what.endsWith("pay the gas") === gas;

/** `most`: what it may let it spend, where that is known. */
export const letsSpendMana = (spender: string, price: string, most?: string): Stops => (asked) => {
  must(called(asked, "approve", AMOY_MANA) && same(asked.call!.args[0], spender) && paidBy(asked, false), asked, `to let ${contractName(spender)} spend its MANA, with a signature`);
  must((asked.call!.args[1] as bigint) >= parseEther(price), asked, `for at least ${price} MANA`);
  must(!most || (asked.call!.args[1] as bigint) <= parseEther(most), asked, `for at most ${most} MANA`);
  return ends(asked);
};

/** New items from the Collection Store for `buyer`, each at its price. */
export const buysNew = (buyer: string, items: { item: Item; price: string }[], gas = false): Stops => (asked) => {
  must(called(asked, "buy", STORE) && paidBy(asked, gas), asked, `to buy from the Collection Store, ${gas ? "and to pay the gas" : "with a signature"}`);
  const bought = asked.call!.args[0] as { collection: string; ids: readonly bigint[]; prices: readonly bigint[]; beneficiaries: readonly string[] }[];
  must(bought.every((l) => l.beneficiaries.length === l.ids.length && l.beneficiaries.every((b) => same(b, buyer))), asked, "for the buyer's own account");
  const lines = bought.flatMap((l) => l.ids.map((id, n) => `${l.collection.toLowerCase()}:${id} at ${l.prices[n]}`)).sort();
  const wanted = items.map(({ item, price }) => `${item.contract.toLowerCase()}:${item.itemId} at ${parseEther(price)}`).sort();
  must(lines.join() === wanted.join(), asked, "for the items on the screen, each at its price");
  return ends(asked);
};

/** One signed listing or offer: what its taker gives and gets. */
type Taken = { asset: Item | Token; price: string };
/** Whether the wallet that is asked is the one that gets it. */
const isIts = (a: Asset, asked: Asked) => asked.by !== undefined && same(a.to, asked.by.from);
const isAsset = (a: Asset, x: Item | Token) => a.kind === ("tokenId" in x ? "token" : "item") && same(a.contract, x.contract) && String(a.value) === ("tokenId" in x ? x.tokenId : x.itemId);
/** The signed trades a call names, as their maker wrote them. */
const tradesIn = (asked: Asked) => (asked.call!.args[0] as { sent: unknown; received: unknown }[]).map((t) => ({ sent: assets(t.sent), received: assets(t.received) }));
/** Accepts signed trades on the marketplace: listings to buy, or an offer. The one who accepts gets `sent` and gives `received`. */
export const accepts = (kind: "listing" | "offer", trades: Taken[], gas: boolean): Stops => (asked) => {
  must(called(asked, "accept", MARKETPLACE) && paidBy(asked, gas), asked, `to accept a signed ${kind}, ${gas ? "and to pay the gas" : "with a signature"}`);
  const found = tradesIn(asked);
  must(found.length === trades.length, asked, `to accept ${trades.length}`);
  for (const { asset, price } of trades) {
    const ok = found.some((t) => {
      const [items, mana] = kind === "listing" ? [t.sent, t.received] : [t.received, t.sent];
      return items.length === 1 && isAsset(items[0]!, asset) && mana.every((a) => a.kind === "MANA") && mana.reduce((sum, a) => sum + a.value, 0n) === parseEther(price);
    });
    must(ok, asked, `for the one on the screen, at ${price} MANA`);
  }
  must(found.every((t) => t.sent.every((a) => isIts(a, asked))), asked, "for the wallet's own account to get it");
  return ends(asked);
};

const DAY = 86_400;
/** A new signed listing or offer, which names no other token or price and expires. */
export const signs = (kind: "listing" | "offer", asset: Item | Token, price: string): Stops => (asked) => {
  const { trade } = asked;
  must(!!trade && same(asked.contract, MARKETPLACE), asked, `to sign a ${kind} on Marketplace V3`);
  const [items, mana] = kind === "listing" ? [trade!.gives, trade!.gets] : [trade!.gets, trade!.gives];
  must(items.length === 1 && isAsset(items[0]!, asset), asked, `about the ${"tokenId" in asset ? "token" : "item"} on the screen`);
  must(mana.length === 1 && mana[0]!.kind === "MANA" && mana[0]!.value === parseEther(price), asked, `for ${price} MANA`);
  must((kind === "listing" ? mana : items).every((a) => isIts(a, asked)), asked, `for the wallet's own account to get the ${kind === "listing" ? "MANA" : "asset"}`);
  const days = (trade!.expires - Date.now() / 1000) / DAY;
  must(days > 0 && days < 731, asked, "with an end date in the next two years");
  return `${ends(asked)}. It would end in ${Math.round(days)} days`;
};

/** Lets the marketplace move the items of a collection, or stops letting it. */
export const letsSell = (collection: string, on = true, operator: string = MARKETPLACE): Stops => (asked) => {
  must(called(asked, "setApprovalForAll", collection) && same(asked.call!.args[0], operator) && asked.call!.args[1] === on && paidBy(asked, false), asked, `to ${on ? "let" : "stop letting"} ${contractName(operator)} sell its items of the collection, with a signature`);
  return ends(asked);
};

export const cancels = (token: Token, gas = false): Stops => (asked) => {
  must(called(asked, "cancelSignature", MARKETPLACE) && paidBy(asked, gas), asked, `to cancel a signed trade, ${gas ? "and to pay the gas" : "with a signature"}`);
  const found = tradesIn(asked);
  must(found.length === 1 && [...found[0]!.sent, ...found[0]!.received].some((a) => isAsset(a, token)), asked, "about the token on the screen");
  return ends(asked);
};

export const transfers = (token: Token, from: string, to: string, gas = false): Stops => (asked) => {
  must(["transferFrom", "safeTransferFrom"].includes(asked.call?.name ?? "") && same(asked.contract, token.contract) && paidBy(asked, gas), asked, `to transfer the token, ${gas ? "and to pay the gas" : "with a signature"}`);
  const [sender, receiver, id] = asked.call!.args;
  must(same(sender, from) && same(receiver, to) && String(id) === token.tokenId, asked, "from its owner to the address on the screen");
  return ends(asked);
};

export const stopsMana = (spender: string): Stops => (asked) => {
  must(called(asked, "approve", AMOY_MANA) && same(asked.call!.args[0], spender) && asked.call!.args[1] === 0n && paidBy(asked, false), asked, `to stop letting ${contractName(spender)} spend its MANA, with a signature`);
  return ends(asked);
};

/** The requests of a step that can come in any order, each of them once. */
export function inAnyOrder(...wanted: Stops[]): Stops[] {
  const left = [...wanted];
  return wanted.map(() => (asked) => {
    let taken = -1;
    const said = either(...left.map((stops, n) => (a: Asked) => {
      const words = stops(a);
      taken = n;
      return words;
    }))(asked);
    left.splice(taken, 1);
    return said;
  });
}

/** What a purchase asks: a signature for the relay, and, when the relay takes none, the wallet's own transaction. */
export const payment = (stops: (gas: boolean) => Stops): [Stops, Maybe] => [stops(false), { maybe: stops(true) }];

/** What the Shop asks when the relay takes nothing: the signature that it can't send, and then the wallet's own transaction. */
export const whenRelayIsDown = (stops: (gas: boolean) => Stops): Stops[] => [stops(false), stops(true)];

/** A request that is taken once, wherever a step's list has it. */
export function once(wanted: Stops): Stops {
  let taken = false;
  return (asked) => {
    const said = wanted(asked);
    must(!taken, asked, "for that only once");
    taken = true;
    return said;
  };
}

/** One of several requests, whichever comes first. */
export const either = (...options: Stops[]): Stops => (asked) => {
  const errors: string[] = [];
  for (const o of options) {
    try {
      return o(asked);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  throw new Error(errors.join("; or "));
};

/** Publishes a collection of `items` items, as `creator`'s. */
export const publishes = (name: string, creator: string, items: number): Stops => (asked) => {
  must(called(asked, "createCollection", AMOY_COLLECTION_MANAGER) && paidBy(asked, false), asked, "to publish a collection, with a signature");
  const { 0: forwarder, 1: factory, 3: named, 6: owner, 7: list } = asked.call!.args;
  must(same(forwarder, AMOY_FORWARDER) && same(factory, AMOY_COLLECTION_FACTORY), asked, "to publish it at the site's own address, where a curator can approve it");
  must(named === name && (list as unknown[]).length === items, asked, `to publish “${name}”, with ${items}`);
  must(same(owner, creator), asked, "as the creator's own");
  must((list as { beneficiary: string }[]).every((i) => same(i.beneficiary, creator)), asked, "with nobody else paid for its items");
  return ends(asked);
};

/** Lets Marketplace V3, and nobody else, sell new items of `collection`. */
export const opensSales = (collection: string): Stops => (asked) => {
  must(called(asked, "setMinters", collection) && paidBy(asked, false), asked, "to let Marketplace V3 sell new items of the collection, with a signature");
  const [minters, values] = asked.call!.args as [string[], boolean[]];
  must(minters.length === 1 && same(minters[0], MARKETPLACE) && values.length === 1 && values[0] === true, asked, "to let Marketplace V3 sell them, and nobody else");
  return ends(asked);
};

/** What a Credit is worth: a tenth of a dollar. */
const CREDIT = parseEther("0.1");
/** Puts a new item on sale for `credits`. */
export const sellsNew = (item: Item, credits: number): Stops => (asked) => {
  const { trade } = asked;
  must(!!trade && same(asked.contract, MARKETPLACE), asked, "to sign a listing on Marketplace V3");
  must(trade!.gives.length === 1 && isAsset(trade!.gives[0]!, item), asked, "about the item on the screen");
  must(trade!.gets.length === 1 && trade!.gets[0]!.kind === "dollars" && trade!.gets[0]!.value === CREDIT * BigInt(credits), asked, `for ${credits} Credits`);
  must(isIts(trade!.gets[0]!, asked), asked, "for the wallet's own account to get the MANA");
  return ends(asked);
};
