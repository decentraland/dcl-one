// What each permission of the settings page is called there, what it is for, and what turning it off changes.
import type { Permission, PermissionUse } from "@/data/lib/shop/checkout/permissions";
import { landNetwork } from "@shop/land/contracts";
import { marketplaceName } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { formatManaPrice, type ManaWei } from "@shop/model/money";

type Text = { what: string; off: string };

/** What the account does with a permission: the page's groups, in its order. */
export const ACTIONS = { buy: "Buy", offers: "Offers", sell: "Sell", rent: "Rent", publish: "Publish" } as const;
export type PermissionAction = keyof typeof ACTIONS;

/** The action a permission is listed under. */
const ACTION: Record<PermissionUse, PermissionAction> = {
  store: "buy",
  market: "buy",
  "old-market": "buy",
  "original-market": "buy",
  "first-market": "buy",
  credits: "buy",
  name: "buy",
  "old-offers": "offers",
  sell: "sell",
  "old-sell": "sell",
  "original-sell": "sell",
  "first-sell": "sell",
  rent: "rent",
  "rent-out": "rent",
  publish: "publish",
  "publish-linked": "publish",
};

export const actionOf = ({ use }: Permission): PermissionAction => ACTION[use];

/** What else one permission serves: it is on, or off, for both. */
export const alsoFor = ({ use }: Permission): string | null => (use === "market" ? "Also pays for your offers when someone accepts them" : null);

/** `what` it is for, and what happens once it is `off`: the end of "If you turn it off, …". */
const TEXT: Record<Exclude<PermissionUse, SellUse>, Text> = {
  store: { what: "Pays for new items you buy from creators with MANA.", off: "your next purchase asks for it again." },
  market: {
    what: "Pays for items you buy with MANA.",
    off: "your open offers can't be accepted until it's on again. Your next purchase or offer asks for it.",
  },
  "old-market": { what: "Pays for listings and offers made on an earlier version of the Marketplace.", off: "offers you still have open there can't be accepted." },
  "original-market": { what: "Pays for listings made on the original Marketplace.", off: "buying one of those listings asks for it again." },
  "first-market": { what: "Paid for listings made on the first version of the original Marketplace.", off: "nothing changes in the Shop: it doesn't sell those listings any more." },
  publish: { what: "Pays the fee when you publish a collection.", off: "your next publication asks for it again." },
  "publish-linked": { what: "Pays the fee when you publish linked items.", off: "your next publication of linked items asks for it again." },
  "old-offers": { what: "Pays for offers you made on the original Marketplace.", off: "offers you still have open there can't be accepted. You can make a new offer instead." },
  credits: { what: "Pays the MANA part when you buy with Credits and MANA.", off: "your next purchase asks only for the MANA it needs." },
  rent: { what: "Pays for LAND you rent.", off: "your next rental asks for it again." },
  name: { what: "Pays for NAMEs you buy with MANA.", off: "your next NAME asks for it again." },
  // The contract takes the LAND from its owner only when it doesn't hold it already.
  "rent-out": { what: "Holds what you put up for rent while someone rents it.", off: "what you have listed for rent can't be rented until it's on again. The exception is anything you haven't claimed back from a rental that ended. Rentals already running aren't affected." },
};

type SellUse = "sell" | "old-sell" | "original-sell" | "first-sell";

const SOLD_BY: Record<Exclude<SellUse, "sell">, string> = {
  "old-sell": "a listing or an offer from an earlier version of the Marketplace",
  "original-sell": "a listing on the original Marketplace",
  "first-sell": "a listing on the first version of the original Marketplace",
};

const isSell = (use: PermissionUse): use is SellUse => use === "sell" || use in SOLD_BY;

/** A marketplace's permission to move what the account sells: of a collection, or all its LAND, Estates or NAMEs. */
function sellText(use: SellUse, property: string | null): Text {
  const it = property === null || property === "LAND" ? "it" : "them";
  const moves = property ? `Moves your ${property}` : "Moves an item of yours in this collection";
  const their = property === "LAND" ? "its" : "their";
  if (use === "sell") {
    return { what: `${moves} when you sell ${it}.`, off: `your ${property ? `${property} on sale` : "items on sale in this collection"} can't be bought, but ${their} listings aren't removed. If you sell ${property ?? "from this collection"} again, they can be bought again at those prices.` };
  }
  // Selling again asks for the current marketplace's permission, never for one of these.
  return { what: `${moves} when ${SOLD_BY[use]} sells ${it}.`, off: `your ${property ?? "items"} on sale there can't be bought, but ${their} listings aren't removed. If you allow it again, they can be bought again at those prices.` };
}

export function permissionText(permission: Permission): Text {
  const { use } = permission;
  return isSell(use) ? sellText(use, propertyName(permission)) : TEXT[use];
}

/** Who holds a permission, as the page names it. */
export function holderName({ use, chainId, spenderAddress }: Permission): string {
  switch (use) {
    case "store":
      return "Decentraland Collection Store";
    case "market":
    case "old-market":
    case "sell":
    case "old-sell":
      return marketplaceName({ contract: spenderAddress, chainId });
    case "original-market":
    case "original-sell":
      return "Original Decentraland Marketplace";
    case "first-market":
    case "first-sell":
      return "Original Decentraland Marketplace (first version)";
    case "publish":
      return "Decentraland Collection Manager";
    case "publish-linked":
      return "Decentraland Third Party Registry";
    case "old-offers":
      return "Decentraland Offers";
    case "credits":
      return "Decentraland Credits";
    case "rent":
    case "rent-out":
      return "Decentraland Rentals";
    case "name":
      return "Decentraland NAMEs";
  }
}

/** Above every MANA there is: a permission for more has no limit in practice, whatever has been spent of it. */
const MANA_SUPPLY = 3_000_000_000n * 10n ** 18n;

export function limitText(amount: bigint): string {
  return amount > MANA_SUPPLY ? "Unlimited MANA" : `Up to ${formatManaPrice(amount as ManaWei)} MANA`;
}

/** What LAND, Estates and NAMEs are called; null for a collection, whose name is read. */
export function propertyName({ chainId, contractAddress }: Permission): string | null {
  if (chainId !== CHAIN.ETHEREUM && chainId !== CHAIN.SEPOLIA) return null;
  const { land, estate, nameRegistrar } = landNetwork(chainId);
  return { [land.toLowerCase()]: "LAND", [estate.toLowerCase()]: "Estates", [nameRegistrar.toLowerCase()]: "NAMEs" }[contractAddress.toLowerCase()] ?? null;
}
