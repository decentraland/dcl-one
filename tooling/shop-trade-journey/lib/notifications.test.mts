import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SEPOLIA_LAND } from "./contracts.mts";
import { dismissBell } from "./scenarios.mts";
import { recentShopNotice, shopDestination, verifyDestination, bellCount, bellRows, listenToBell, landArrived, linksTo, newNotice, nowOnSale, storedAfter, type Expected, type Notice } from "./notifications.mts";

const token = { contract: `0x${"ab".repeat(20)}`, tokenId: "16" };
const notice = (over: Partial<Notice> = {}): Notice => ({
  id: "1", type: "item_sold", timestamp: "1798469807000", created_at: "2026-12-28T14:57:08.435Z",
  metadata: { link: `https://shop.example.com/marketplace/contracts/0x${"AB".repeat(20)}/tokens/16` }, ...over,
});
const sold: Expected = { type: "item_sold", about: (n) => linksTo(n, token) };

describe("a Shop notification after the link change", () => {
  const site = "https://shop.example.com";
  const fresh = notice({ created_at: "2026-12-30T15:22:01Z", metadata: { ...notice().metadata, nftName: "Red hat", tokenId: token.tokenId } });
  it("checks Parcel against the signed coordinates, including negatives and the token id alone", () => {
    for (const [x, y] of [[87, 155], [-19, -5], [0, 0]] as const) {
      const tokenId = String((BigInt.asUintN(128, BigInt(x)) << 128n) + BigInt.asUintN(128, BigInt(y)));
      const link = site + "/shop/token/" + SEPOLIA_LAND + "/" + tokenId;
      for (const nftName of ["Parcel", "LAND " + x + "," + y, undefined]) {
        const target = shopDestination({ ...fresh, metadata: { link, nftName, tokenId } }, site);
        verifyDestination(target, link, "Parcel", x + ", " + y);
        assert.throws(() => verifyDestination(target, link, "Parcel", "7, 8"), /expected.*shown/i);
        assert.throws(() => verifyDestination(target, link, "Parcel"));
        assert.throws(() => verifyDestination(target, link, "Other", x + "," + y), /expected.*shown/i);
      }
    }
    const target = shopDestination(fresh, site);
    assert.throws(() => verifyDestination(target, site + target.path, "Parcel", "87,155"), /Red hat.*Parcel/);
  });
  it("uses the stored time and keeps the row number, ignoring older links and unrelated notices", () => {
    const boundary = { ...fresh, created_at: "2026-12-30T15:22:00Z" };
    assert.equal(recentShopNotice([notice(), boundary]), -1);
    assert.equal(recentShopNotice([notice(), { ...fresh, type: "event" }, fresh]), 2);
    assert.equal(recentShopNotice([{ ...fresh, created_at: "invalid" }]), -1);
  });
  it("matches the exact Marketplace redirect and token heading including an issue number", () => {
    const target = shopDestination(fresh, site);
    const url = site + "/shop/token/" + token.contract + "/16";
    verifyDestination(target, url, "Red hat #5");
    assert.throws(() => verifyDestination(target, url + "0", "Red hat"));
    assert.throws(() => verifyDestination(target, url, "Red hat box"));
    assert.throws(() => verifyDestination(target, url.replace(site, "https://other.example"), "Red hat"));
    assert.throws(() => shopDestination({ ...fresh, metadata: { ...fresh.metadata, tokenId: "17" } }, site));
  });
  it("checks stored and rendered links against the configured origin before clicking", () => {
    for (const link of ["https://other.example/shop", "//other.example/shop", "https://shop.example.com.other.example/shop", "javascript:void(0)"]) {
      assert.throws(() => shopDestination({ ...fresh, metadata: { ...fresh.metadata, link } }, site));
      assert.throws(() => shopDestination(fresh, site, link));
    }
  });
  it("checks an item, collection or store against its own name and destination", () => {
    for (const [prefix, kind] of [["item", "item"], ["collections", "collection"], ["accounts", "accounts"]] as const) {
      const suffix = token.contract + (kind === "item" ? "/10" : "");
      const link = (kind === "item" ? "/shop/" : "/marketplace/") + prefix + "/" + suffix;
      const metadata = { link, contractAddress: token.contract, itemId: "10", nftName: "Hat", collectionName: "Hats", storeName: "The store" };
      const target = shopDestination({ ...fresh, metadata }, site);
      verifyDestination(target, site + "/shop/" + kind + "/" + suffix, kind === "item" ? "Hat" : kind === "collection" ? "Hats" : "The store");
    }
  });
});

describe("the bell left closed", () => {
  it("uses Escape on the open panel and waits for it to disappear", async () => {
    let open = true;
    const actions: string[] = [];
    const panel = {
      isVisible: async () => open,
      waitFor: async ({ state }: { state: string }) => { actions.push(state); open = false; },
    };
    const x = { page: {
      getByRole: (role: string, opts: { name: string }) => {
        assert.deepEqual([role, opts.name], ["dialog", "Notifications"]);
        return panel;
      },
      keyboard: { press: async (key: string) => { actions.push(key); } },
    } };
    await dismissBell(x as never);
    await dismissBell(x as never);
    assert.deepEqual(actions, ["Escape", "hidden"]);
  });
  const page = [{ id: "earlier", read: false }, { id: "new", read: false }];
  it("forgets the previous page and ignores a late reply from it", async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const tab = {
      on: (name: string, handler: (event: unknown) => void) => listeners.set(name, handler),
      mainFrame: () => "main",
    } as unknown as Parameters<typeof listenToBell>[0];
    listenToBell(tab);
    const reply = (json: () => Promise<unknown>) => listeners.get("response")!({
      ok: () => true, url: () => "https://shop.example.com/notifications/notifications",
      request: () => ({ method: () => "GET" }), json,
    });
    reply(async () => ({ notifications: page }));
    await Promise.resolve();
    assert.deepEqual(bellRows(tab), page);
    let finish!: (value: unknown) => void;
    const late = new Promise((resolve) => { finish = resolve; });
    reply(() => late);
    listeners.get("request")!({ isNavigationRequest: () => true, frame: tab.mainFrame });
    assert.deepEqual(bellRows(tab), []);
    reply(async () => ({ notifications: [{ id: "new", read: true, metadata: {} }] }));
    finish({ notifications: page });
    await Promise.resolve();
    assert.deepEqual(bellRows(tab), [{ id: "new", read: true }]);
  });
  it("needs the new row as well as the unread count", () => {
    assert.equal(bellCount(page, "new", "Notifications, 2 unread in the latest 20").ok, true);
    assert.equal(bellCount(page, "new", "Notifications, 1 unread").ok, false);
    assert.equal(bellCount(page, "other", "Notifications, 2 unread").ok, false);
    assert.equal(bellCount(page, "new", "Notifications").ok, false);
    assert.equal(bellCount([{ id: "new", read: true }], "new", "Notifications").ok, false);
  });
});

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

describe("nowOnSale", () => {
  const item = { contract: token.contract, itemId: "2" };
  const told = (metadata: object, type = "item_published") => newNotice([notice({ type, metadata })], new Set(), nowOnSale(item)) !== undefined;
  it("finds the item's, and no other item's or kind's", () => {
    const about = { contractAddress: `0x${"AB".repeat(20)}`, itemId: "2" };
    assert.deepEqual([told(about), told({ ...about, itemId: "3" }), told({ ...about, contractAddress: "0x" }), told(about, "item_sold")], [true, false, false, false]);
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
