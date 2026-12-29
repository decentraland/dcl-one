import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { landArrived, linksTo, newNotice, storedAfter, type Expected, type Notice } from "./notifications.mts";

const token = { contract: `0x${"ab".repeat(20)}`, tokenId: "16" };
const notice = (over: Partial<Notice> = {}): Notice => ({
  id: "1", type: "item_sold", timestamp: "1798469807000", created_at: "2026-12-28T14:57:08.435Z",
  metadata: { link: `https://shop.example.com/marketplace/contracts/0x${"AB".repeat(20)}/tokens/16` }, ...over,
});
const sold: Expected = { type: "item_sold", about: (n) => linksTo(n, token) };

describe("linksTo", () => {
  it("matches the token's whole number, whatever the address's case", () => assert.ok(linksTo(notice(), token)));
  it("refuses another token that ends the same, and a link to a list", () => {
    assert.ok(!linksTo(notice(), { ...token, tokenId: "6" }));
    assert.ok(!linksTo(notice({ metadata: { link: "https://shop.example.com/marketplace/account?section=bids" } }), token));
    assert.ok(!linksTo(notice({ metadata: {} }), token));
  });
});

describe("landArrived", () => {
  const estates = `0x${"cd".repeat(20)}`;
  const arrived = (category: string, tokenId = "16") => notice({ type: "land_transfer_received", metadata: { link: "/profile/me/assets", category, tokenId } });
  const found = (n: Notice, contract = token.contract) => newNotice([n], new Set(), landArrived({ ...token, contract }, estates)) === n;
  it("finds the LAND by its number", () => assert.deepEqual([found(arrived("parcel")), found(arrived("parcel", "6"))], [true, false]));
  it("tells an Estate from the LAND of the same number", () => {
    assert.deepEqual([found(arrived("estate")), found(arrived("estate"), estates.toUpperCase().replace("0X", "0x")), found(arrived("parcel"), estates)], [false, true, false]);
  });
});

describe("newNotice", () => {
  it("finds the one about the event", () => assert.equal(newNotice([notice({ id: "2", type: "bid_received" }), notice()], new Set(), sold)?.id, "1"));
  it("leaves out one that was there before", () => assert.equal(newNotice([notice()], new Set(["1"]), sold), undefined));
  it("fails on two for one event", () => assert.throws(() => newNotice([notice(), notice({ id: "2" })], new Set(), sold), /2 notifications/));
});

describe("storedAfter", () => {
  it("is the time from the event to its notification", () => assert.equal(storedAfter(notice()), 21_435));
});
