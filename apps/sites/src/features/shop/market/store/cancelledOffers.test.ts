import { afterEach, describe, expect, it } from "vitest";
import { isOfferAcceptLocked, isOfferCancelLocked, reserveOfferAccept, reserveOfferCancel, resetCancelledOffersForTests } from "./cancelledOffers";

afterEach(() => resetCancelledOffersForTests());

describe("the offers store's locks", () => {
  it("lets one write hold a key at a time, and frees it when nothing went out", () => {
    const first = reserveOfferAccept("137:0xabc:1")!;
    expect([isOfferAcceptLocked("137:0xabc:1"), reserveOfferAccept("137:0xabc:1")]).toEqual([true, null]);
    first.release();
    expect(isOfferAcceptLocked("137:0xabc:1")).toBe(false);
    expect(reserveOfferAccept("137:0xabc:1")).not.toBeNull();
  });

  it("keeps a write that went out, or may have, for the page's life", () => {
    const sent = reserveOfferCancel("t-1")!;
    sent.sent();
    sent.release();
    expect([isOfferCancelLocked("t-1"), reserveOfferCancel("t-1")]).toEqual([true, null]);
  });

  it("never lets a late end of one attempt free the next one's", () => {
    const first = reserveOfferCancel("t-1")!;
    first.release();
    const next = reserveOfferCancel("t-1")!;
    first.release();
    expect([isOfferCancelLocked("t-1"), reserveOfferCancel("t-1")]).toEqual([true, null]);
    next.release();
    expect(isOfferCancelLocked("t-1")).toBe(false);
  });

  it("keeps the acceptances of a token apart from the cancellations of an offer", () => {
    reserveOfferAccept("same")!.sent();
    expect([isOfferCancelLocked("same"), reserveOfferCancel("same")]).toEqual([false, expect.anything()]);
  });
});
