// The buyer and the holder use different windows. Both read the Shop's real offer.
import { parseEther } from "viem";
import { SEPOLIA_ESTATES, SEPOLIA_MASKS } from "./contracts.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { allowsMarketplace } from "./given.mts";
import { ESTATES, holderOf, offersOnLand } from "./land.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { aboutNow, holdsOffer, INDEXED_MS, lower, noOffersLeft, offerNotice, PAGE_MS, type Context, type Step } from "./scenarios.mts";
import { cancelOffer, catalogue, freeToken, itemOf, itemUrl, makeOffer, sendOffer, shopApi, tokensOf, tokenUrl, type Item, type Offer, type Token } from "./shop.mts";
import { onlyOf } from "./staged.mts";
import { cancels, maskEnd, signs } from "./stops.mts";
import { bidderPage } from "./watch.mts";

type Target = Item | Token;
type Bid = Offer & { tokenId?: string | null; itemId?: string; contractAddress: string };
async function bids(c: Context, item: Item) {
  const result = await shopApi<{ data?: { results?: Bid[] } }>(c.sites,
    `bids?contractAddress=${item.contract}&itemId=${item.itemId}&status=open&limit=100`);
  return result?.data?.results;
}

export function anyCopy(bid: Bid, item: Item, bidder: string, price: string) {
  return (bid.tokenId == null || bid.tokenId === "") && bid.itemId === item.itemId && lower(bid.contractAddress) === lower(item.contract) &&
    lower(bid.bidder) === lower(bidder) && bid.price === String(parseEther(price));
}

async function heldCopy(c: Context): Promise<Token> {
  const listed = await catalogue(c.sites, "contractAddress=" + c.item.contract + "&isOnSale=false&first=100");
  const copy = (await tokensOf(c.sites, c.item.contract, c.a.address)).find(t => itemOf(t) === c.item.itemId);
  if (!copy || !listed.some(row => row.itemId === c.item.itemId && lower(row.contractAddress) === lower(c.item.contract) && row.available > 0))
    throw new Waiting("A needs a copy of the configured item, off sale with copies left");
  const offers = await bids(c, c.item);
  if (!offers) throw new Error("The Shop did not answer for the item's offers");
  if (offers.length) throw new Waiting("The item and its copies need to start without offers");
  return copy;
}

async function showBid(c: Context, target: Target, estate: boolean, s: StepTools) {
  const page = c.a.page;
  await page.goto("itemId" in target ? itemUrl(c.sites, target) : tokenUrl(c.sites, target));
  const activity = page.getByTestId(estate ? "land-activity" : "item-activity");
  const tab = activity.getByRole("tab", { name: /^Offers/ });
  await tab.click({ timeout: PAGE_MS });
  const rows = estate ? activity.locator(".shop-landtoken__bid-row") : activity.getByTestId("activity-offer");
  const bidder = rows.filter({ has: page.locator(`a[href*="${lower(c.b.address)}" i]`) });
  await bidder.first().waitFor({ timeout: PAGE_MS });
  const cell = estate ? bidder.locator(".shop-landtoken__stat-value").nth(1) : bidder.getByRole("cell").nth(1);
  const amount = (await cell.innerText({ timeout: PAGE_MS })).match(/[\d.,]+/)?.[0]?.replaceAll(",", "");
  if (await bidder.count() !== 1 || !amount || parseEther(amount) !== parseEther(c.price))
    throw new Error(`A sees ${await bidder.count()} offers by B at ${amount ?? "no price"} MANA`);
  await s.shot("B's offer as seen by A");
}

export function localOffer(c: Context, kind: "item" | "mask" | "Estate"): Step[] {
  const item = kind === "item";
  const estate = kind === "Estate";
  const at = item ? AMOY : SEPOLIA;
  const shown = { date: "", readAt: 0 };
  let token!: Token;
  let from = 0;
  let size = 0n;
  const target = (): Target => item ? c.item : token;
  const parcels = () => c.chain.readContract({ address: SEPOLIA_ESTATES, abi: ESTATES, functionName: "getEstateSize", args: [BigInt(token.tokenId)] });
  return [
    {
      name: item ? "A holds a copy of an item that is off sale" : estate ? "A owns an Estate with parcels" : "A owns a free mask", part: "given", actor: "A",
      async run() {
        const found = item ? await heldCopy(c) : await freeToken(c.sites, estate ? SEPOLIA_ESTATES : SEPOLIA_MASKS, c.a.address);
        if (!found) throw new Waiting("A needs a free " + kind);
        token = found;
        if (lower(await holderOf(c, token)) !== lower(c.a.address)) throw new Error("The chain does not show A as the owner");
        if (estate && !(size = await parcels())) throw new Waiting("The Estate needs parcels");
      },
    },
    allowsMarketplace(c, c.b, true, at),
    {
      name: item ? "B signs an offer for any copy of the item" : "B signs an offer for A's " + kind,
      part: "when", actor: "B",
      stops: asked => signs("offer", target(), c.price, at, kind === "mask" ? shown : undefined)(asked),
      async run(s) {
        const { page } = c.b;
        from = aboutNow();
        if (item) {
          await page.goto(itemUrl(c.sites, c.item));
          await page.getByTestId("cta-make-offer").click({ timeout: PAGE_MS });
          await sendOffer(page, c.price, s);
          await s.wait("one open offer by B for any copy", async () => {
            const found = await bids(c, c.item);
            return found?.length === 1 && anyCopy(found[0]!, c.item, c.b.address, c.price) ? true : undefined;
          }, INDEXED_MS);
        } else {
          if (estate) await offersOnLand(c, c.b, token, c.price, s);
          else await makeOffer(page, c.sites, token, c.price, s, date => {
            shown.date = date;
            shown.readAt = Date.now();
            maskEnd(30, shown);
          });
          await holdsOffer(c, s, c.b, token, c.price);
        }
      },
    },
    { name: "A sees B's offer and price on the page", actor: "A", part: "then", run: s => showBid(c, target(), estate, s) },
    ...(item ? [] : [bidderPage(c.b, () => token, c.price), offerNotice(c, c.a, c.price, () => from)]),
    {
      name: "B cancels the offer from My items", part: "when", actor: "B",
      stops: asked => onlyOf(c.b, target(), cancels(target(), !item, at))(asked),
      run: s => cancelOffer(c.b.page, c.sites, target(), s),
    },
    ...(item ? [] : [bidderPage(c.b, () => token, null)]),
    {
      name: "The Shop has no open offer and A still owns it", part: "then", actor: "The Shop",
      async run(s) {
        if (item) await s.wait("no open offer on the item", async () => (await bids(c, c.item))?.length === 0 ? true : undefined, INDEXED_MS);
        else await noOffersLeft(c, s, token);
        if (lower(await holderOf(c, token)) !== lower(c.a.address) || (estate && await parcels() !== size))
          throw new Error("Ownership or the Estate's parcel count changed");
      },
    },
  ];
}
