// What the use cases about trading start from, and what must be so after them. In a run that sends nothing, a listing or an
// offer of an earlier day is staged. In one that sends, its owner makes it, in the Shop, and a permission is turned on or
// off to be as the case needs it.
import { prepare } from "./timing.mts";
import { bidderPage, ownerPage } from "./watch.mts";
import { erc721Abi, parseEther, type Hex } from "viem";
import { sentFromNow } from "./actor.mts";
import { manaPermission, startsWith } from "./case.mts";
import { named } from "./chain.mts";
import { SEPOLIA_MASKS, SEPOLIA_NAMES } from "./contracts.mts";
import { moveToken } from "./direct.mts";
import type { Asks, Stops, StepTools } from "./evidence.mts";
import { inbox, newNotice } from "./notifications.mts";
import { AMOY, placeOf, type Place } from "./places.mts";
import { aboutNow, checkSale, hearsOfLand, holdsOffer, listedAt, lower, notForSale, notified, offerOf, ownedAfter, PAGE_MS, shownAsOwner, sold, type Context, type Person, type Sides, type Step } from "./scenarios.mts";
import { buyButton, freeToken, idleToken, listToken, makeOffer, ownerAction, text, tokenUrl, type Token } from "./shop.mts";
import { seenByShop } from "./shop-node.mts";
import { seesAllowance, seesApproval, seesOwner } from "./stage.mts";
import { showStaged, stagedTrade, type Staged } from "./staged.mts";
import { signs } from "./stops.mts";

/** How long the owner's notification of an offer is waited for, where the case isn't about it. */
const NOTICE_MS = 60_000;
export const people = (c: Context) => [c.a, c.b].filter((x) => x?.page);
export const otherThan = (c: Context, x: Person) => (x.name === c.a.name ? c.b : c.a);

/** For a run that sends: a free token of `x`'s. When it has none, the other one gives it one of its own. */
async function ownOrGiven(c: Context, s: StepTools, x: Person, contract: string): Promise<Token | undefined> {
  const free = (who: Person) => freeToken(c.sites, contract, who.address);
  const [own, other] = [await free(x), otherThan(c, x)];
  if (x.mail || other.mail || lower(contract) === SEPOLIA_MASKS || lower(contract) === SEPOLIA_NAMES) return own;
  const theirs = own || !other.wallet ? undefined : await free(other);
  if (!theirs) return own;
  await moveToken(c, other, theirs, x.address);
  await seenByShop(c.chain, `that ${x.name} has the token`, async (chain) => lower(await chain.readContract({ address: theirs.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(theirs.tokenId)] })) === lower(x.address));
  await shownAsOwner(c, s, theirs, x);
  // Or it would come during the use case, and pass for the notice of another transfer.
  await hearsOfLand(c, s, x, theirs);
  s.note(`${x.name} had none, so ${other.name} gave it one`);
  return theirs;
}
/** A token of the harness's collection that `x` holds and isn't on sale, or one `of` another. In a run that sends nothing, one
 * that holds none, as an account by email, is seen to hold one of the other's. */
export const holds = (c: Context, x: Person, got: (t: Token) => void, of?: { contract: string; called: string }): Step => ({
  name: `${x.name} holds ${of?.called ?? "a token"} that isn't on sale`, part: "given",
  actor: "Chain",
  async run(s) {
    const contract = of?.contract ?? lower(c.item.contract);
    const own = await (c.gas ? ownOrGiven(c, s, x, contract) : idleToken(c.sites, contract, x.address));
    const has = own ? 1n : await c.chain.readContract({ address: contract as Hex, abi: erc721Abi, functionName: "balanceOf", args: [x.address] });
    if (!own && has) throw new Error(`the chain says that ${x.name} holds ${has}, and the Shop shows none that is free`);
    const other = otherThan(c, x);
    const token = own ?? (c.gas ? undefined : await idleToken(c.sites, contract, other.address));
    if (!token) throw new Error(`${x.name} holds none`);
    const holder = own ? x : other;
    const owner = await c.chain.readContract({ address: token.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)] });
    if (lower(owner) !== lower(holder.address)) throw new Error(`the Shop says that ${holder.name} holds ${named(token)}, and the chain says someone else does`);
    if (!own) await Promise.all(people(c).map((p) => seesOwner(p, placeOf(c.chain.chain.id), token, x.address)));
    got(token);
    return own ? `It is ${named(token)}` : `${x.name} holds none, so this run's windows see it hold ${named(token)}, which is ${other.name}'s`;
  },
});

/** How a person puts a token up for sale and makes an offer on one: on the pages of an item's copy, unless it is something
 * else. `of`: its contract, where it isn't the run's collection. */
export type Pages = { at: Place; of?: string; list(c: Context, x: Person, t: Token, price: string, s: StepTools): Promise<void>; offer(c: Context, x: Person, t: Token, price: string, s: StepTools): Promise<void> };
export const COPIES: Pages = {
  at: AMOY,
  async list(c, x, t, price, s) {
    await ownerAction(x.page, c.sites, t, "owner-resell", s);
    await listToken(x.page, price, s);
  },
  offer: (c, x, t, price, s) => makeOffer(x.page, c.sites, t, price, s),
};

export const sellPermission = (c: Context, x: Person, on: boolean, { at, of }: Pick<Pages, "at" | "of"> = COPIES): Step => ({
  name: `${x.name} ${on ? "lets" : "doesn't let"} the marketplace sell its items of the collection`, part: "given",
  actor: "Chain",
  run: () => startsWith(c, x, { what: "items", for: at.marketplace, ...(of ? { of } : {}) }, on),
});
export const allowsMarketplace = (c: Context, x: Person, on: boolean, at = AMOY) => manaPermission(c, x, at.marketplace, "the marketplace", on);

/** `x` has it on sale. `got`: how the windows are told that it no longer is, where it is staged. */
export const onSale = (c: Context, x: Person, token: () => Token, price: string, got: (off: () => Promise<void>) => void = () => {}, pages = COPIES, watch = false): Step[] => {
  const name = `${x.name} has it on sale for ${price} MANA`;
  if (!c.gas) {
    return [{
      name, part: "given",
      actor: "Staged",
      async run() {
        const trade = await stagedTrade(c, "listing", x, token(), price);
        const offs = await Promise.all(people(c).map((p) => showStaged(p.page, trade)));
        // On Amoy A's and B's wallets really gave the permission, on an earlier day. An account by email never did.
        const { at, of = c.item.contract } = pages;
        if (pages.of || x.mail) await Promise.all(people(c).map((p) => seesApproval(p, at, { contract: of, owner: x.address, operator: at.marketplace })));
        got(async () => void (await Promise.all(offs.map((off) => off()))));
        return "Only this run's windows see it";
      },
    }];
  }
  return [
    sellPermission(c, x, true, pages),
    {
      name, part: "given",
      actor: x.name,
      asks: [(asked) => signs("listing", token(), price, pages.at)(asked)],
      async run(s) {
        await prepare(c, "sell", x, token(), price);
        await pages.list(c, x, token(), price, s);
        if (!watch) await listedAt(c, s, token(), parseEther(price));
      },
    },
    ...(watch ? [
      ownerPage(x, token, price),
      { name: "The Shop lists it at that price", actor: x.name, part: "given", run: async (s) => { await listedAt(c, s, token(), parseEther(price)); } } satisfies Step,
    ] : []),
  ];
};

export const listedByOwner = (c: Context, x: Person, token: () => Token, price: string, pages = COPIES) =>
  onSale(c, x, token, price, undefined, pages, true);

/** `x` has an open offer on someone else's token. `ended`: one that ended, which only a staged one can be on the same day. */
export const offered = (c: Context, x: Person, owner: Person, token: () => Token, price: string, { ended = false, got = () => {}, pages = COPIES }: { ended?: boolean; got?: (s: Staged) => void; pages?: Pages } = {}): Step[] => {
  const name = `${x.name} has ${ended ? "an offer that ended" : "an open offer"} of ${price} MANA on it`;
  if (!c.gas) {
    return [{
      name, part: "given",
      actor: "Staged",
      async run() {
        const trade = await stagedTrade(c, "offer", x, token(), price, { owner: owner.address, ended });
        await Promise.all(people(c).map((p) => showStaged(p.page, trade)));
        // As for a listing: only on Amoy, and only A's and B's wallets, was the permission really given.
        if (pages.of || x.mail) await Promise.all(people(c).map((p) => seesAllowance(p, pages.at.marketplace, parseEther(price), pages.at, x)));
        got(trade);
        return "Only this run's windows see it";
      },
    }];
  }
  return [
    allowsMarketplace(c, x, true, pages.at),
    {
      name, part: "given",
      actor: x.name,
      asks: [(asked) => signs("offer", token(), price, pages.at)(asked)],
      async run(s) {
        const from = aboutNow();
        await prepare(c, "offer", x, token(), price);
        await pages.offer(c, x, token(), price, s);
        await holdsOffer(c, s, x, token(), price);
        // UC-16 is about this notification. Here it's only told from the ones that nobody expects.
        const told = await s.wait(`${owner.name}'s notification of it`, async () => newNotice(await inbox(owner.key, c.sites).catch(() => []), c.known, offerOf(price, from)), NOTICE_MS).catch(() => null);
        if (told) c.known.add(told.id);
        else s.note(`${owner.name} wasn't notified of it in a minute`);
      },
    },
    bidderPage(x, token, price),
  ];
};

/** `x`, who doesn't own it, sees it on sale at `price`. */
export const canBuy = (c: Context, x: Person, token: () => Token, price: string): Step => ({
  name: `${x.name} can buy it for ${price} MANA`, part: "then",
  actor: x.name,
  async run(s) {
    await listedAt(c, s, token(), parseEther(price));
    await x.page.goto(tokenUrl(c.sites, token()));
    await buyButton(x.page).waitFor({ timeout: PAGE_MS });
    const shown = await text(x.page, "item-price");
    if (shown.match(/\d[\d.,]*/)?.[0] !== price) throw new Error(`the token's page shows a price of “${shown}”, not ${price} MANA`);
  },
});
/** `x`, who doesn't own it, sees that it isn't on sale any more. */
export const cantBuy = (c: Context, x: Person, token: () => Token): Step => ({
  name: `${x.name} can no longer buy it`, part: "then",
  actor: x.name,
  async run(s) {
    await listedAt(c, s, token(), null);
    await x.page.goto(tokenUrl(c.sites, token()));
    await notForSale(x);
  },
});

/** Whether `x`'s own wallet paid any gas since `from` was called: what the harness sends from it before that is no part of it. */
export function noGas(x: Person): { from(): void; step: Step } {
  let before = 0;
  return {
    from: () => void (before = x.wallet.sent.length),
    step: {
      name: `${x.name}'s wallet paid no gas`, part: "then",
      actor: x.name,
      onFailure: "goes on",
      async run() {
        const sent = x.wallet.sent.length - before;
        if (sent) throw new Error(`${x.name}'s wallet sent ${sent} transactions of its own`);
      },
    },
  };
}

/** The step in which a token passes from one to the other for its price, and all that must follow. `by`: who acts in it. */
export const sale = (c: Context, sides: Sides, token: () => Token, how: { name: string; by: Person; stops: Stops; asks?: Asks; run(s: StepTools): Promise<void | string> }): Step[] => [
  {
    name: how.name, part: "when",
    actor: how.by.name,
    stops: how.stops,
    ...(how.asks ? { asks: how.asks } : {}),
    async run(s) {
      const sent = sentFromNow(how.by);
      await prepare(c, how.by === sides.from ? "accept" : "buy", how.by, token());
      const detail = await how.run(s);
      const paid = await checkSale(c, s, token(), sent, sides);
      return detail ? paid + ". " + detail : paid;
    },
  },
  how.by === sides.from ? ownerPage(sides.from, token, "sold") : ownerPage(sides.to, token, "off", "purchase"),
  ...ownedAfter(c, token, sides),
  notified(c, sides.from, "the token sold", sold(token)),
];
