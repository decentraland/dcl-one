// The Shop's notifications as their recipient gets them: read from the site's API with a signed request, and shown in the
// bell's panel.
import type { Page } from "playwright-core";
import type { Hex } from "viem";
import { SEPOLIA_LAND } from "./contracts.mts";
import { tokenWords } from "./asked.mts";
import { signedGet } from "./signed.mts";

export type Notice = {
  id: string;
  type: string;
  /** When the event happened, in epoch milliseconds, and when the site stored its notification. */
  timestamp: string;
  created_at: string;
  metadata: { nftName?: string; itemName?: string; collectionName?: string; storeName?: string; title?: string; description?: string; link?: string; price?: string; category?: string; tokenId?: string; contractAddress?: string; itemId?: string };
};
// The link is stored with the notification. An older event may have been stored after the site changed.
const linksFrom = Date.parse("2026-12-30T15:22:00Z");
export function recentShopNotice(list: Notice[]) {
  return list.findIndex(n => Date.parse(n.created_at) > linksFrom &&
    (["item_sold", "item_published", "bid_accepted", "royalties_earned", "item_discounted"].includes(n.type) ||
      !!n.metadata.collectionName || !!n.metadata.storeName));
}

function onSite(value: string, origin: string) {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error("The notification leads to another site");
  return url;
}

export function shopDestination(n: Notice, origin: string, rendered?: string) {
  const m = n.metadata;
  if (!m.link) throw new Error("The Shop notification has no link");
  const link = onSite(m.link, origin);
  if (rendered !== undefined && onSite(rendered, origin).href !== link.href)
    throw new Error("The bell's link differs from the notification");
  const path = link.pathname.toLowerCase();
  const classic = /^\/marketplace\/contracts\/(0x[a-f0-9]{40})\/(items|tokens)\/(\d+)$/.exec(path);
  const direct = /^\/shop\/(token|item)\/(0x[a-f0-9]{40})\/(\d+)$/.exec(path);
  if (classic || direct) {
    const contract = classic?.[1] ?? direct![2]!;
    const kind = classic ? classic[2] === "items" ? "item" : "token" : direct![1]!;
    const number = classic?.[3] ?? direct![3]!;
    const expected = kind === "item" ? m.itemId ?? m.tokenId : m.tokenId;
    if ((m.contractAddress && m.contractAddress.toLowerCase() !== contract) ||
        (expected !== undefined && String(expected) !== number) || (n.type === "item_published" && kind !== "item"))
      throw new Error("The link points to a different asset from the notification");
    return { origin, path: "/shop/" + kind + "/" + contract + "/" + number, name: m.nftName ?? m.itemName, token: kind === "token" };
  }
  const shop = /^\/(?:marketplace\/(collections|accounts)|shop\/(collection|accounts))\/(0x[a-f0-9]{40})$/.exec(path);
  if (shop) {
    const store = (shop[1] ?? shop[2]) === "accounts";
    const name = store ? m.storeName : m.collectionName;
    if (name && (store || !m.contractAddress || shop[3] === m.contractAddress.toLowerCase()))
      return { origin, path: "/shop/" + (store ? "accounts" : "collection") + "/" + shop[3], name, token: false };
  }
  throw new Error("The link does not point to the named Shop page");
}

export function parcelAt(target: ReturnType<typeof shopDestination>) {
  const prefix = "/shop/token/" + SEPOLIA_LAND + "/";
  if (!target.token || !target.path.startsWith(prefix)) return undefined;
  return tokenWords(SEPOLIA_LAND, target.path.slice(prefix.length)).replace(/^the LAND /, "");
}

export function verifyDestination(target: ReturnType<typeof shopDestination>, url: string, heading: string, coordinates = "") {
  const shown = heading.trim().replace(/\s+/g, " ");
  const expected = target.name?.trim().replace(/\s+/g, " ");
  if (onSite(url, target.origin).pathname.toLowerCase() !== target.path)
    throw new Error("The bell opened a different Shop page");
  const parcel = parcelAt(target);
  if (parcel) {
    const named = expected?.match(/(?:^|[^\d-])(-?\d+)\s*,\s*(-?\d+)(?!\d)/);
    const wanted = named ? named[1] + "," + named[2] : parcel;
    if (wanted !== parcel || coordinates.trim().replace(/\s*,\s*/, ",") !== parcel ||
        !(shown === "Parcel" || (expected && shown === expected)))
      throw new Error(`Expected “Parcel” at ${wanted} (token ${parcel}). Shown “${shown}” at “${coordinates || "no coordinates"}”.`);
    return;
  }
  if (!shown || (expected && shown !== expected && !(target.token && shown.replace(/ #\d+$/, "") === expected)))
    throw new Error(`Expected “${expected || "a heading"}”. Shown “${shown}”.`);
}

type BellRow = Pick<Notice, "id"> & { read: boolean };
const rows = new WeakMap<Page, BellRow[]>();
export const bellRows = (page: Page) => rows.get(page) ?? [];

/** Opening the bell refreshes it. Keep only the row order and read marks the page fetched on its own. */
export function listenToBell(page: Page) {
  let version = 0;
  page.on("request", (request) => {
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
    } catch {
      // Navigation can precede its frame. Discard the previous list in that case too.
    }
    version++;
    rows.delete(page);
  });
  page.on("response", (response) => {
    if (response.request().method() !== "GET" || new URL(response.url()).pathname !== "/notifications/notifications" || !response.ok()) return;
    const at = ++version;
    response.json().then(({ notifications }: { notifications: BellRow[] }) => {
      if (version === at) rows.set(page, notifications.map(({ id, read }) => ({ id, read })));
    }).catch(() => {});
  });
}

export function bellCount(list: BellRow[], id: string, label: string) {
  const count = list.filter((n) => !n.read).length;
  const mine = list.find((n) => n.id === id);
  const unread = Number(label.match(/^Notifications, (\d+) unread\b/)?.[1]);
  return {
    ok: mine?.read === false && unread === count,
    shown: `${label || "no bell"}, ${count} unread on the page’s list, ${!mine ? "new row missing" : mine.read ? "already read" : "new row unread"}`,
  };
}

/** One a scenario expects: `about` tells it from the others of its type. */
export type Expected = { type: "bid_received" | "bid_accepted" | "item_sold" | "land_transfer_received" | "item_published"; about(n: Notice): boolean };

/** The latest 50 notifications of the key's wallet. */
export const inbox = async (key: Hex, sites: string): Promise<Notice[]> => (await signedGet<{ notifications: Notice[] }>(key, `${sites}/notifications/notifications?limit=50`)).notifications;

/** Whether a notification links to `token`, wherever its link's site is. */
export function linksTo(n: Notice, token: { contract: string; tokenId: string }): boolean {
  const path = n.metadata.link && URL.canParse(n.metadata.link, "https://any.example") ? new URL(n.metadata.link, "https://any.example").pathname.toLowerCase() : "";
  return path.endsWith(`/contracts/${token.contract.toLowerCase()}/tokens/${token.tokenId}`);
}

/** The same for an item that its creator sells. */
export function linksToItem(n: Notice, item: { contract: string; itemId: string }): boolean {
  const path = n.metadata.link && URL.canParse(n.metadata.link, "https://any.example") ? new URL(n.metadata.link, "https://any.example").pathname.toLowerCase() : "";
  return path.endsWith(`/contracts/${item.contract.toLowerCase()}/items/${item.itemId}`);
}

/** What the site tells whoever a LAND or an Estate arrives to, bought ones included. Its link is to the profile, so it's told by its number. */
export const landArrived = (land: { contract: string; tokenId: string }, estates: string): Expected => ({
  type: "land_transfer_received",
  about: (n) => n.metadata.tokenId === land.tokenId && n.metadata.category === (land.contract.toLowerCase() === estates ? "estate" : "parcel"),
});

/** What the site tells whoever asked about an item that wasn't for sale, once it is. */
export const nowOnSale = (item: { contract: string; itemId: string }): Expected => ({
  type: "item_published",
  about: (n) => n.metadata.contractAddress?.toLowerCase() === item.contract && n.metadata.itemId === item.itemId,
});

/** The one that `expected` describes among those not in `known`. Two of them for one event is a fault. */
export function newNotice(notices: Notice[], known: ReadonlySet<string>, expected: Expected): Notice | undefined {
  const found = notices.filter((n) => !known.has(n.id) && n.type === expected.type && expected.about(n));
  if (found.length > 1) throw new Error(`${found.length} notifications of type ${expected.type} for one event`);
  return found[0];
}

/** How long after its event the site stored it. */
export const storedAfter = (n: Notice): number => Date.parse(n.created_at) - Number(n.timestamp);
