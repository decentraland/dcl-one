// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { cancellationMayBeSent, movingListings, oldListingDown, settleMoving, type OldListing } from "./movingListings";

const ACCOUNT = "0x00000000000000000000000000000000000000aa";
const jacket: OldListing = { id: "o1", name: "Neon Jacket", contractAddress: "0x00000000000000000000000000000000000000cc", itemId: "1" };

afterEach(() => localStorage.clear());

describe("an old listing with two attempts", () => {
  // Attempts are read in their keys' order, which says nothing of which came first.
  it.each([
    ["the dismissed one is read first", "a", "b"],
    ["the dismissed one is read last", "b", "a"],
  ])("should be told again for the one its creator didn't dismiss when %s", (_, dismissed, later) => {
    cancellationMayBeSent(ACCOUNT, dismissed, jacket);
    settleMoving(ACCOUNT, () => true);
    expect(movingListings(ACCOUNT)).toMatchObject([{ id: "o1", state: "sent", told: true }]);
    cancellationMayBeSent(ACCOUNT, later, jacket);
    expect(movingListings(ACCOUNT)).toMatchObject([{ id: "o1", state: "sent", told: false }]);
    settleMoving(ACCOUNT, () => true);
    expect(movingListings(ACCOUNT)).toMatchObject([{ id: "o1", state: "sent", told: true }]);
  });

  it("should be down, and told, once seen to come down and listed again, whatever an attempt left", () => {
    cancellationMayBeSent(ACCOUNT, "a", jacket);
    oldListingDown(ACCOUNT, jacket, true);
    cancellationMayBeSent(ACCOUNT, "z", jacket);
    expect(movingListings(ACCOUNT)).toMatchObject([{ id: "o1", state: "removed", told: true }]);
  });
});
