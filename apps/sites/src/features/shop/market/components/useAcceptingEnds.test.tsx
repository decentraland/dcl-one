// @vitest-environment jsdom
// How the lock of a closed acceptance ends, by what the records of its tries say. That a page looks only while no dialog
// is open is AcceptBid's.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SendRecord } from "../ethereum/records";
import { isOfferAcceptLocked, reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "../store/cancelledOffers";
import { useAcceptingEnds } from "./useAcceptingEnds";

const s = vi.hoisted(() => ({ records: [] as unknown[], forgot: vi.fn() }));
vi.mock("../ethereum/resolve", async (original) => ({ ...(await original<object>()), resolveRecords: async () => s.records }));
vi.mock("./offerReview", () => ({ forgetSold: s.forgot }));

const TOKEN = { chainId: 1, contractAddress: `0x${"1a".repeat(20)}`, tokenId: "7" };
const KEY = tokenKey(TOKEN);
const SEND = "1:action:acceptOffer:example";
const tried = (outcome: SendRecord["outcome"], sentAt: number) => ({ purchase: SEND, step: "buy", attempt: "a", hash: "0x01", nonce: 4, maxFee: "1", sentAt, outcome });

/** The page of the token, with the lock its closed dialog left. */
function page() {
  const client = new QueryClient();
  renderHook(() => useAcceptingEnds(TOKEN as never, `0x${"5e".repeat(20)}`, true), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

describe("when a closed acceptance of an offer ends", () => {
  let hold: ReturnType<typeof reserveOfferAccept>;
  beforeEach(() => {
    s.forgot.mockClear();
    hold = reserveOfferAccept(KEY, { offer: "t-1", purchase: SEND });
  });
  afterEach(resetCancelledOffersForTests);

  it("should let the token go when every try since failed", async () => {
    s.records = [tried("dropped", Date.now())];
    page();
    await waitFor(() => expect(isOfferAcceptLocked(KEY)).toBe(false));
    expect(s.forgot).not.toHaveBeenCalled();
  });

  it("should not end it for a try that failed before this one", async () => {
    s.records = [tried("dropped", Date.now() - 60_000)];
    page();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOfferAcceptLocked(KEY)).toBe(true);
  });

  it("should know the token sold when the try that went through is an earlier one, thought lost", async () => {
    s.records = [tried("success", Date.now() - 60_000), tried("dropped", Date.now())];
    page();
    await waitFor(() => expect(s.forgot).toHaveBeenCalledOnce());
    hold!.release();
    expect(isOfferAcceptLocked(KEY)).toBe(true);
  });
});
