// The Shop's notifications as their recipient gets them: read from the site's API with a signed request, and shown in the
// bell's panel.
import type { Hex } from "viem";
import { signedGet } from "./signed.mts";

export type Notice = {
  id: string;
  type: string;
  /** When the event happened, in epoch milliseconds, and when the site stored its notification. */
  timestamp: string;
  created_at: string;
  metadata: { title?: string; description?: string; link?: string; price?: string; category?: string; tokenId?: string };
};
/** One a scenario expects: `about` tells it from the others of its type. */
export type Expected = { type: "bid_received" | "bid_accepted" | "item_sold" | "land_transfer_received"; about(n: Notice): boolean };

/** The latest 50 notifications of the key's wallet. */
export const inbox = async (key: Hex, sites: string): Promise<Notice[]> => (await signedGet<{ notifications: Notice[] }>(key, `${sites}/notifications/notifications?limit=50`)).notifications;

/** Whether a notification links to `token`, wherever its link's site is. */
export function linksTo(n: Notice, token: { contract: string; tokenId: string }): boolean {
  const path = n.metadata.link && URL.canParse(n.metadata.link, "https://any.example") ? new URL(n.metadata.link, "https://any.example").pathname.toLowerCase() : "";
  return path.endsWith(`/contracts/${token.contract.toLowerCase()}/tokens/${token.tokenId}`);
}

/** What the site tells whoever a LAND or an Estate arrives to, bought ones included. Its link is to the profile, so it's told by its number. */
export const landArrived = (land: { contract: string; tokenId: string }, estates: string): Expected => ({
  type: "land_transfer_received",
  about: (n) => n.metadata.tokenId === land.tokenId && n.metadata.category === (land.contract.toLowerCase() === estates ? "estate" : "parcel"),
});

/** The one that `expected` describes among those not in `known`. Two of them for one event is a fault. */
export function newNotice(notices: Notice[], known: ReadonlySet<string>, expected: Expected): Notice | undefined {
  const found = notices.filter((n) => !known.has(n.id) && n.type === expected.type && expected.about(n));
  if (found.length > 1) throw new Error(`${found.length} notifications of type ${expected.type} for one event`);
  return found[0];
}

/** How long after its event the site stored it. */
export const storedAfter = (n: Notice): number => Date.parse(n.created_at) - Number(n.timestamp);
