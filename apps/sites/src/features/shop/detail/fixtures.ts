
import type { PurchaseOffer } from "@shop/model/purchase";
import type { Session } from "@shop/model/settlement";
import { creatorOrder, nameRegistration, parcelResale, storeMint, wearableResale } from "@shop/payment/fixtures";
import type { OfferSource } from "@shop/checkout/offer-source";

export type OfferKind = "storeMint" | "creatorOrder" | "resale" | "parcel" | "name";

const BUILD: Record<OfferKind, (session: Session) => PurchaseOffer> = {
  storeMint: (s) => storeMint(s),
  creatorOrder: (s) => creatorOrder(s),
  resale: (s) => wearableResale(s),
  parcel: (s) => parcelResale(s),
  name: (s) => nameRegistration(s),
};

export function withCreditsOutage(offer: PurchaseOffer): PurchaseOffer {
  if (!offer.eligibility.allowed.includes("credits")) return offer;
  return { ...offer, quotes: offer.quotes.filter((q) => q.method !== "credits"), unavailable: [{ method: "credits", missing: "manaUsdRate" }] };
}

export type OfferScenario = { kind: OfferKind; outage?: boolean } | "routeMissing" | "failed" | "loading";

export function fixtureOfferSource(scenario: OfferScenario): OfferSource & { calls: number } {
  const source = Object.assign(
    async (queries: Parameters<OfferSource>[0], session: Session) => {
      source.calls++;
      if (scenario === "loading") return new Promise<never>(() => {});
      if (scenario === "failed") throw new Error("quote route answered 500");
      if (scenario === "routeMissing") {
        const { OfferRouteMissing } = await import("@shop/checkout/offer-source");
        throw new OfferRouteMissing("no route");
      }
      const offer = BUILD[scenario.kind](session);
      const answer = scenario.outage ? withCreditsOutage(offer) : offer;
      return Object.fromEntries(queries.map((q) => [q.key, answer]));
    },
    { calls: 0 },
  );
  return source;
}
