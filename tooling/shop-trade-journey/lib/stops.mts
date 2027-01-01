// What a wallet should be asked for at the point where a run that sends nothing ends. Each checks the request against what
// the screen promised, and throws when it is another one, or for another price, token or contract.
import { encodeAbiParameters, keccak256, parseEther, type Hex } from "viem";
import { assets, callIn, contractName, onlyAt, tokenWords, type Asked, type Asset } from "./asked.mts";
import { AMOY_COLLECTION_FACTORY, AMOY_COLLECTION_MANAGER, AMOY_COUPON_MANAGER, AMOY_CREDITS_MANAGER, AMOY_DISCOUNTS, AMOY_FORWARDER, SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_NAME_SALES, SEPOLIA_RENTALS } from "./contracts.mts";
import { CREDIT as CENTS, cents } from "./credits.mts";
import type { Maybe, Stops } from "./evidence.mts";
import { cancelCall, endCall } from "./direct.mts";
import { AMOY, placeOf, SEPOLIA, type Place } from "./places.mts";
import type { Item, Token } from "./shop.mts";
import type { SignedTrade } from "./wallet.mts";

export const MARKETPLACE = AMOY.marketplace;
export const STORE = "0xe36abc9ec616c83caaa386541380829106149d68";

const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
/** A request that passed: what it was, for the report. */
const ends = (asked: Asked) => `The wallet is asked ${asked.what}, and declines`;
/** `at`: the testnet that the request has to be for. */
function must(so: boolean, asked: Asked, wanted: string, at: Place = AMOY): void {
  onlyAt(at)(asked);
  if (!so) throw new Error(`the wallet was asked ${asked.what}, and it should be asked ${wanted}`);
}
const called = (asked: Asked, name: string, contract: string) => asked.call?.name === name && same(asked.contract, contract);

/** `gas`: the wallet's own transaction, or, without it, a signature that the relay takes and pays for. */
const paidBy = (asked: Asked, gas: boolean) => asked.what.endsWith("pay the gas") === gas;
/** Nothing is relayed on Sepolia: the wallet pays for all it does there. */
const paysAlone = (at: Place) => at === SEPOLIA;
const how = (gas: boolean) => (gas ? "and to pay the gas" : "with a signature");

/** `most`: what it may let it spend, where that is known. */
export const letsSpendMana = (spender: string, price: string, most?: string, at: Place = AMOY): Stops => (asked) => {
  must(called(asked, "approve", at.mana) && same(asked.call!.args[0], spender) && paidBy(asked, paysAlone(at)), asked, `to let ${contractName(spender)} spend its MANA, ${how(paysAlone(at))}`, at);
  must((asked.call!.args[1] as bigint) >= parseEther(price), asked, `for at least ${price} MANA`, at);
  must(!most || (asked.call!.args[1] as bigint) <= parseEther(most), asked, `for at most ${most} MANA`, at);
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

type UseCredits = {
  credits: readonly { value: bigint; expiresAt: bigint; salt: string }[]; creditsSignatures: readonly string[];
  externalCall: { target: string; selector: string; data: string }; maxUncreditedValue: bigint; maxCreditedValue: bigint;
};
/**
 * The same new items, paid with Credits: with none of the wallet's MANA, or with `mana` of it at most for the rest. `shown`:
 * the Credits that the screen says. It has to be with the one credit that the site gave for them in this step, as it gave it:
 * a page could keep one from before, which is just as good, and what the wallet signs can be used by whoever has it. So the
 * wallet's own transaction, once the relay refuses, is with that same credit too.
 */
export const buysWithCredits = (buyer: string, items: { item: Item; price: string }[], shown: () => number, { gas = false, mana }: { gas?: boolean; mana?: string } = {}): Stops => (asked) => {
  must(called(asked, "useCredits", AMOY_CREDITS_MANAGER) && paidBy(asked, gas), asked, `to pay with Credits, ${how(gas)}`);
  const { credits, creditsSignatures, externalCall, maxUncreditedValue, maxCreditedValue } = asked.call!.args[0] as UseCredits;
  must(credits.length === 1 && creditsSignatures.length === 1, asked, "to pay with one credit");
  const [credit, given] = [credits[0]!, asked.credits?.[0]];
  must(!!given && asked.credits!.every((g) => g?.salt === given.salt), asked, "with a credit that the site gave in this step, and gave only one");
  must(
    same(credit.salt, given!.salt) && credit.value === given!.value && credit.expiresAt === given!.expires && same(creditsSignatures[0], given!.signature) && maxCreditedValue === given!.most,
    asked, "with the credit that the site gave in this step, just as it gave it",
  );
  must([...given!.items].sort().join() === items.map(({ item }) => `${item.contract.toLowerCase()}:${item.itemId}`).sort().join(), asked, "with a credit given for the items on the screen");
  must(given!.cents === cents(shown()), asked, `with a credit of ${shown()} Credits, as the screen says, and not of ${given!.cents / CENTS}`);
  must(mana === undefined ? !maxUncreditedValue : maxUncreditedValue > 0n && maxUncreditedValue <= parseEther(mana), asked, mana === undefined ? "for none of its MANA" : `for at most ${mana} MANA of its own`);
  buysNew(buyer, items, gas)({ ...asked, contract: externalCall.target, call: callIn(`${externalCall.selector}${externalCall.data.slice(2)}`) ?? { name: "", args: [] } });
  must(maxCreditedValue + maxUncreditedValue >= items.reduce((sum, { price }) => sum + parseEther(price), 0n), asked, "for enough to pay for all of them");
  return ends(asked);
};

/** One signed listing or offer: what its taker gives and gets. */
type Taken = { asset: Item | Token; price: string };
/** Whether the wallet that is asked is the one that gets it. */
const isIts = (a: Asset, asked: Asked) => asked.by !== undefined && same(a.to, asked.by.from);
const isAsset = (a: Asset, x: Item | Token) => a.kind === ("tokenId" in x ? "token" : "item") && same(a.contract, x.contract) && String(a.value) === ("tokenId" in x ? x.tokenId : x.itemId);
/** The signed trades a call names, as their maker wrote them. */
const tradesIn = (asked: Asked) => (asked.call!.args[0] as { sent: unknown; received: unknown }[]).map((t) => ({ sent: assets(t.sent, placeOf(asked.by!.chain)), received: assets(t.received, placeOf(asked.by!.chain)) }));
/** Accepts signed trades on the marketplace: listings to buy, or an offer. The one who accepts gets `sent` and gives `received`. */
export const accepts = (kind: "listing" | "offer", trades: Taken[], gas: boolean, at: Place = AMOY): Stops => (asked) => {
  must(called(asked, "accept", at.marketplace) && paidBy(asked, gas), asked, `to accept a signed ${kind}, ${how(gas)}`, at);
  const found = tradesIn(asked);
  must(found.length === trades.length, asked, `to accept ${trades.length}`, at);
  for (const { asset, price } of trades) {
    const ok = found.some((t) => {
      const [items, mana] = kind === "listing" ? [t.sent, t.received] : [t.received, t.sent];
      return items.length === 1 && isAsset(items[0]!, asset) && mana.every((a) => a.kind === "MANA") && mana.reduce((sum, a) => sum + a.value, 0n) === parseEther(price);
    });
    must(ok, asked, `for the one on the screen, at ${price} MANA`, at);
  }
  must(found.every((t) => t.sent.every((a) => isIts(a, asked))), asked, "for the wallet's own account to get it", at);
  return ends(asked);
};

const DAY = 86_400;
/** Anyone may take it, from now on: the clock that wrote it can be a little ahead of this one. */
const openToAll = (asked: Asked, at: Place = AMOY) => must(!asked.trade!.reserved && asked.trade!.starts <= Date.now() / 1000 + 60, asked, "for anyone to take, from now on", at);
type OfferDate = { date: string; readAt: number };

/** The form picks a local calendar day. Keep that day even if approval crosses midnight. */
export function maskEnd(days: 1 | 7 | 30, shown?: OfferDate): number {
  const end = new Date((shown?.readAt ?? Date.now()) + (days === 1 ? 0 : days * DAY * 1000));
  if (days === 1) end.setDate(end.getDate() + 1);
  const day = [end.getFullYear(), end.getMonth() + 1, end.getDate()].map(n => String(n).padStart(2, "0")).join("-");
  if (shown && shown.date !== day) throw new Error(`The offer shows an expiration date of ${shown.date || "none"}. Expected ${day}.`);
  return end.setHours(23, 59, 59, 0) / 1000;
}

/** A new signed listing or offer, which names no other token or price and expires. */
export const signs = (kind: "listing" | "offer", asset: Item | Token, price: string, at: Place = AMOY, offer?: "email" | OfferDate): Stops => (asked) => {
  const { trade } = asked;
  must(!!trade && same(asked.contract, at.marketplace), asked, `to sign a ${kind} on Marketplace V3`, at);
  const [items, mana] = kind === "listing" ? [trade!.gives, trade!.gets] : [trade!.gets, trade!.gives];
  must(items.length === 1 && isAsset(items[0]!, asset), asked, `about the ${"tokenId" in asset ? "token" : "item"} on the screen`, at);
  must(mana.length === 1 && mana[0]!.kind === "MANA" && mana[0]!.value === parseEther(price), asked, `for ${price} MANA`, at);
  must((kind === "listing" ? mana : items).every((a) => isIts(a, asked)), asked, `for the wallet's own account to get the ${kind === "listing" ? "MANA" : "asset"}`, at);
  // One that can be taken again stays open after its first sale, where nothing here would cancel it.
  must(trade!.uses === 1 && !trade!.conditions, asked, "to be taken once, and on no other condition", at);
  openToAll(asked, at);
  if (same(asset.contract, SEPOLIA_MASKS) || offer === "email") {
    const end = kind === "offer" && offer === "email" ? maskEnd(1) : maskEnd(30, typeof offer === "object" ? offer : undefined);
    must(trade!.expires === end, asked, `through the last second of the expiration date (expected ${end}, received ${trade!.expires})`, at);
  }
  const days = (trade!.expires - Date.now() / 1000) / DAY;
  must(days > 0 && days < 731, asked, "with an end date in the next two years", at);
  return `${ends(asked)}. It would end in ${Math.round(days)} days`;
};

/** Lets the marketplace move the items of a collection, or stops letting it. */
export const letsSell = (collection: string, on = true, operator?: string, at: Place = AMOY): Stops => letsMove(collection, on, operator ?? at.marketplace, at);
const letsMove = (collection: string, on: boolean, operator: string, at: Place): Stops => (asked) => {
  must(called(asked, "setApprovalForAll", collection) && same(asked.call!.args[0], operator) && asked.call!.args[1] === on && paidBy(asked, paysAlone(at)), asked, `to ${on ? "let" : "stop letting"} ${contractName(operator)} move its items of the collection, ${how(paysAlone(at))}`, at);
  return ends(asked);
};

export const cancels = (token: Item | Token, gas = false, at: Place = AMOY): Stops => (asked) => {
  must(called(asked, "cancelSignature", at.marketplace) && paidBy(asked, gas), asked, `to cancel a signed trade, ${how(gas)}`, at);
  const found = tradesIn(asked);
  must(found.length === 1 && [...found[0]!.sent, ...found[0]!.received].some((a) => isAsset(a, token)), asked, "about the token on the screen", at);
  return ends(asked);
};

/** A trade as a call names it, with nothing that its maker didn't sign: who takes it says who gets it. */
const asSigned = (call: Asked["call"]) => {
  const [trade] = call!.args[0] as [{ checks: { allowedProof: unknown }; sent: { beneficiary: unknown }[] }];
  const plain = { ...trade, checks: { ...trade.checks, allowedProof: null }, sent: trade.sent.map((a) => ({ ...a, beneficiary: null })) };
  return JSON.stringify(plain, (_, v: unknown) => (typeof v === "bigint" ? String(v) : typeof v === "string" ? v.toLowerCase() : v));
};
/** What `stops` takes, and only about the trade that `made` names, just as its maker signed it: another one of the same token at the
 * same price can pay somebody else, or give it to them. */
export const onlyThe = (made: () => { signer: Hex; trade: SignedTrade } | undefined, stops: Stops): Stops => (asked) => {
  const said = stops(asked);
  const wanted = made();
  if (!wanted) throw new Error("this run has signed no such trade");
  const { signer, trade } = wanted;
  if ((asked.call!.args[0] as unknown[]).length !== 1 || !same(asked.contract, trade.contract) || asSigned(asked.call) !== asSigned(callIn(cancelCall(signer, trade)))) throw new Error(`the wallet was asked ${asked.what}, and it isn't about the one that was signed in this run`);
  return said;
};
/** The seller's signature for one acceptance, sent by the relay: of the offer made in this run, for no one but the seller. */
export const relayedOffer = (seller: Hex, made: Parameters<typeof onlyThe>[0], token: Token, price: string): Stops => (asked) => {
  must(!!asked.relayedAcceptance && same(asked.by?.from, seller), asked, "for the seller to accept through the relay");
  const said = onlyThe(made, accepts("offer", [{ asset: token, price }], false))(asked);
  const [offer] = asked.call!.args[0] as [{ checks: { allowedProof: unknown[] } }];
  must(offer.checks.allowedProof.length === 0, asked, "for the open offer without an allowlist proof");
  return said;
};
export const transfers = (token: Token, from: string, to: string, gas = false, at: Place = AMOY): Stops => (asked) => {
  must(["transferFrom", "safeTransferFrom"].includes(asked.call?.name ?? "") && same(asked.contract, token.contract) && paidBy(asked, gas), asked, `to transfer the token, ${how(gas)}`, at);
  const [sender, receiver, id, data] = asked.call!.args;
  if (same(token.contract, SEPOLIA_MASKS) || same(token.contract, SEPOLIA_NAMES)) must(data === undefined || data === "0x", asked, "without extra transfer data", at);
  must(same(sender, from) && same(receiver, to) && String(id) === token.tokenId, asked, "from its owner to the address on the screen", at);
  return ends(asked);
};

/** Hands a NAME's ENS record to `to`, which goes before the NAME itself. */
export const handsRecord = (token: Token, to: string, at: Place = SEPOLIA): Stops => (asked) => {
  must(called(asked, "reclaim", token.contract) && paidBy(asked, true), asked, `to hand over the NAME's record, ${how(true)}`, at);
  const [id, receiver] = asked.call!.args;
  must(String(id) === token.tokenId && same(receiver, to), asked, "of this NAME, to the address on the screen", at);
  return ends(asked);
};

export const stopsMana = (spender: string, at: Place = AMOY): Stops => (asked) => {
  must(called(asked, "approve", at.mana) && same(asked.call!.args[0], spender) && asked.call!.args[1] === 0n && paidBy(asked, paysAlone(at)), asked, `to stop letting ${contractName(spender)} spend its MANA, ${how(paysAlone(at))}`, at);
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
    if (taken) throw new Error(`the wallet was asked ${asked.what} again, and it should be asked for that only once`);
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
/** When the site ends a listing whose creator picked no date. */
const NO_END = Date.UTC(2100, 0, 1) / 1000;
/** Puts a new item on sale for `credits`. `supply`: how many of it there can be. */
export const sellsNew = (item: Item, credits: number, supply: number): Stops => (asked) => {
  const { trade } = asked;
  must(!!trade && same(asked.contract, MARKETPLACE), asked, "to sign a listing on Marketplace V3");
  must(trade!.gives.length === 1 && isAsset(trade!.gives[0]!, item), asked, "about the item on the screen");
  must(trade!.gets.length === 1 && trade!.gets[0]!.kind === "dollars" && trade!.gets[0]!.value === CREDIT * BigInt(credits), asked, `for ${credits} Credits`);
  must(isIts(trade!.gets[0]!, asked), asked, "for the wallet's own account to get the MANA");
  must(!trade!.conditions, asked, "on no other condition");
  must(trade!.uses >= 1 && trade!.uses <= supply, asked, `to be taken no more than ${supply} times, as many as there can be`);
  openToAll(asked);
  must(trade!.expires > Date.now() / 1000 && trade!.expires <= NO_END, asked, "with an end date to come, and none after the site's own for a listing with no date");
  return `${ends(asked)}. It would end on ${new Date(trade!.expires * 1000).toISOString().slice(0, 10)}`;
};

/** Issues `count` new copies of an item to `to`. The relay pays for it. */
export const issues = (item: Item, to: string, count: number): Stops => (asked) => {
  must(called(asked, "issueTokens", item.contract) && paidBy(asked, false), asked, "to issue copies of the collection's items, with a signature");
  const [people, ids] = asked.call!.args as [string[], bigint[]];
  must(people.length === count && ids.length === count, asked, `for ${count} in all`);
  must(people.every((p) => same(p, to)) && ids.every((id) => String(id) === item.itemId), asked, "for the account and the item on the screen, and no other");
  return ends(asked);
};

/** What a discount on this collection alone is signed over: the root of a tree with one leaf, which is the leaf. */
export const rootOf = (collection: string): Hex => keccak256(keccak256(encodeAbiParameters([{ type: "address" }], [collection as Hex])));
/** The Shop signs a discount of a part of the price, and one with no limit for this many. */
export const [A_PART, NO_LIMIT] = [1n, 1_000_000];
/** A discount of `pct`% on the items of `collection` and no other, for `days` from now. */
export const startsDiscount = (collection: string, pct: number, days: number): Stops => (asked) => {
  const { discount } = asked;
  must(!!discount && same(asked.contract, AMOY_COUPON_MANAGER) && same(discount.names, AMOY_DISCOUNTS), asked, "to sign a discount");
  must(discount!.kind === A_PART && discount!.off === BigInt(pct * 10_000), asked, `for ${pct}% off`);
  must(same(discount!.root, rootOf(collection)), asked, "on the collection on the screen, and no other");
  must(discount!.uses === NO_LIMIT && !discount!.conditions && !discount!.reserved, asked, "for anyone, with no limit of copies and on no other condition");
  const now = Date.now() / 1000;
  must(discount!.starts <= now + 60 && Math.abs(discount!.expires - now - days * DAY) < 15 * 60, asked, `from now on, for ${days === 1 ? "a day" : `${days} days`}`);
  return ends(asked);
};
/** Ends the discount that `made` names, just as its creator signed it. The wallet pays for it. */
export const endsDiscount = (made: () => SignedTrade | undefined): Stops => (asked) => {
  must(called(asked, "endDiscounts", AMOY_COUPON_MANAGER) && paidBy(asked, true), asked, "to end a discount, and to pay the gas");
  const wanted = made();
  if (!wanted) throw new Error("this run has signed no discount");
  const plain = (call: Asked["call"]) => JSON.stringify(call!.args, (_, v: unknown) => (typeof v === "bigint" ? String(v) : typeof v === "string" ? v.toLowerCase() : v));
  must(plain(asked.call) === plain(callIn(endCall(wanted))), asked, "about the one that it signed, and no other");
  return ends(asked);
};

// The rest are Sepolia's, where the wallet pays for everything.
export type Period = { days: number; perDay: string };
/** The end of a rental listing whose date nobody changed: the last second of the day, here, that is 30 days after its form opened. */
export const rentalEnds = (opened: number): number => {
  const day = new Date(opened + 30 * DAY * 1000);
  return Math.trunc(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() / 1000) - 1;
};
/** How long ago the form may have opened, which can be on the day before. */
const FORM_MS = 15 * 60_000;
/** Signs a new rental listing: each of `periods`, for anyone, until the date that its form comes with. */
export const rentsOut = (land: Token, periods: Period[]): Stops => (asked) => {
  const { rental } = asked;
  must(!!rental, asked, "to sign a rental listing on the Rentals contract", SEPOLIA);
  must(same(rental!.contract, land.contract) && rental!.tokenId === land.tokenId, asked, "about the LAND on the screen", SEPOLIA);
  const told = rental!.days.map((d, n) => `${d.least}-${d.most} at ${rental!.perDay[n]}`).sort();
  must(!rental!.uneven && told.join() === periods.map((p) => `${p.days}-${p.days} at ${parseEther(p.perDay)}`).sort().join(), asked, `for ${periods.map((p) => `${p.days} days at ${p.perDay} MANA a day`).join(" and ")}`, SEPOLIA);
  must(BigInt(rental!.to) === 0n, asked, "for anyone to rent", SEPOLIA);
  const days = (rental!.expires - Date.now() / 1000) / DAY;
  must([Date.now(), Date.now() - FORM_MS].some((t) => rental!.expires === rentalEnds(t)), asked, "with the end date that the form comes with, 30 days from now", SEPOLIA);
  return `${ends(asked)}. It would end in ${Math.round(days)} days`;
};
/** Rents a LAND from `lessor`, and lets `operator` use it. */
export const rents = (land: Token, lessor: string, { days, perDay }: Period, operator: string): Stops => (asked) => {
  must(called(asked, "acceptListing", SEPOLIA_RENTALS) && paidBy(asked, true), asked, "to rent on the Rentals contract, and to pay the gas", SEPOLIA);
  const [listing, who, index, length] = asked.call!.args as [{ signer: string; contractAddress: string; tokenId: bigint; pricePerDay: readonly bigint[] }, string, bigint, bigint];
  must(same(listing.signer, lessor) && same(listing.contractAddress, land.contract) && String(listing.tokenId) === land.tokenId, asked, "for the LAND on the screen, from its owner", SEPOLIA);
  must(length === BigInt(days) && listing.pricePerDay[Number(index)] === parseEther(perDay), asked, `for ${days} days at ${perDay} MANA a day`, SEPOLIA);
  must(same(who, operator), asked, "with the operator on the screen", SEPOLIA);
  return ends(asked);
};
/** Registers a new NAME, as `owner`'s. */
export const registers = (name: string, owner: string): Stops => (asked) => {
  must(called(asked, "register", SEPOLIA_NAME_SALES) && paidBy(asked, true), asked, "to register a NAME, and to pay the gas", SEPOLIA);
  must(asked.call!.args[0] === name && same(asked.call!.args[1], owner), asked, `for “${name}”, as the wallet's own`, SEPOLIA);
  return ends(asked);
};
const onRentals = (name: "bumpAssetIndex" | "claim", wanted: string) => (land: Token): Stops => (asked) => {
  must(called(asked, name, SEPOLIA_RENTALS) && paidBy(asked, true), asked, `${wanted}, and to pay the gas`, SEPOLIA);
  const [contract, id] = (asked.call!.args as [unknown, unknown]).flat() as [string, bigint];
  must(asked.call!.args.flat().length === 2 && same(contract, land.contract) && String(id) === land.tokenId, asked, `about ${tokenWords(land.contract, land.tokenId)}`, SEPOLIA);
  return ends(asked);
};
export const stopsRenting = onRentals("bumpAssetIndex", "to take down the rental listing");
export const claimsBack = onRentals("claim", "to claim the LAND back");
