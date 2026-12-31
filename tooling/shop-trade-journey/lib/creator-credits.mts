// A creator's own listing, bought with Credits: at its price, or for less while the creator's discount is on.
import type { Asked } from "./asked.mts";
import { owned } from "./case.mts";
import type { Minted } from "./chain.mts";
import { about, finds, FOR_DISCOUNTS, FULL, PCT, REDUCED, requireListing, seesPrice, startsDiscountInStore, type Made } from "./creator.mts";
import { linksTo, linksToItem } from "./notifications.mts";
import { AMOY } from "./places.mts";
import { creditsDown, hasCredits, lower, notified, purchase, type Context, type Step } from "./scenarios.mts";
import { buyItem, priceIn } from "./shop.mts";
import { startsDiscount } from "./stops.mts";
import { cardFor, checkPurchase, type Card, type Discount } from "./world-guard.mts";

/** A starts a discount on its collection, which the run ends if nothing else does. */
export const discounted = (c: Context, item: () => Made, part: Step["part"]): Step => ({
  name: `A starts a discount of ${PCT}% for a day in My store, and signs`, part,
  actor: "A",
  stops: about(item, (i) => startsDiscount(i.contract, PCT, 1)),
  run: (s) => startsDiscountInStore(c, s),
});
/** The creator's listing of `item`, as the Shop has it: signed by `creator`, for `credits` Credits. */
export async function listingCard(sites: string, item: Made, creator: string, credits: number): Promise<Card> {
  const card = await cardFor(sites, { category: item.category ?? "", contractAddress: item.contract, itemId: item.itemId, name: item.name, priceCredits: credits,
    available: item.available, listingType: "primary", chainId: AMOY.chain.id, tradeId: item.trade });
  if (!card?.trade || card.trade.currency !== "dollars" || lower(card.trade.signer) !== lower(creator) || lower(card.trade.beneficiary) !== lower(creator))
    throw new Error(`“${item.name}” needs its creator's own listing at ${credits} Credits`);
  return card;
}
/** Pays that listing with the one credit that the site gave in this step, and with no MANA. */
export function paysListing(asked: Asked, buyer: string, card: Card | undefined, sends: boolean, discount?: Discount) {
  if (!card) throw new Error("The wallet was asked before the listing was read");
  checkPurchase(asked, buyer, card, sends ? asked.credits?.[0] ?? undefined : undefined, discount);
  return asked.what;
}

/** The creator is told that B bought its item. The notice leads to the new token, or to the item. */
export const creatorTold = (c: Context, item: () => Made, token: () => Minted): Step =>
  notified(c, c.a, "B bought its item", () => ({ type: "item_sold", about: n => linksTo(n, token()) || linksToItem(n, item()) }));

/** B pays the lower price of an item in its creator's discount. The run ends the discount afterwards. */
export function buysDiscounted(c: Context): Step[] {
  let [item, card, token]: [Made?, Card?, Minted?] = [];
  let [had, price] = [NaN, NaN];
  const its = () => item!;
  return [
    finds(c, FOR_DISCOUNTS!, i => { requireListing(i); item = i; }),
    seesPrice(c, its, FULL, { name: `B sees it for ${FULL} Credits, with no discount` }),
    discounted(c, its, "given"),
    seesPrice(c, its, REDUCED, { was: FULL, name: `B sees ${FULL} Credits struck, and ${REDUCED} as the price` }),
    hasCredits(c, c.b, credits => (had = credits)),
    {
      name: `B buys it with Credits, for ${REDUCED}`, part: "when", actor: "B",
      asks: [asked => paysListing(asked, c.b.address, card, true, { credits: REDUCED, pct: PCT, signature: c.a.wallet.discounts.at(-1)?.signature })],
      async run(s) {
        card = await listingCard(c.sites, its(), c.a.address, FULL);
        const { minted: [mint], spent } = await purchase(c, s, 1, async () => void await buyItem(c.b.page, c.sites, its(), "credits", s, shown => {
          price = priceIn(shown);
          if (price !== REDUCED) throw new Error(`The purchase shows ${price} Credits, and the discounted price is ${REDUCED}`);
        }), c.b, its().contract);
        if (mint!.itemId !== its().itemId) throw new Error(`The purchase gave B item ${mint!.itemId}, not ${its().itemId}`);
        if (spent !== 0n) throw new Error("The purchase took MANA from B");
        token = mint!;
        return `B paid ${REDUCED} Credits and no MANA`;
      },
    },
    creditsDown(c, c.b, () => had, () => price),
    owned(c, c.b, () => token!),
    creatorTold(c, its, () => token!),
  ];
}
