import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { bidsOf, figure, priceIn, followPurchase, saleOf } from "./shop.mts";

/** Something a page shows. `off`: how a button says that it can't be pressed. */
type Shown = { id: string; words?: string; off?: "disabled" | "aria-disabled"; pressed?: () => void };
/** A page that shows what `now` says, for the few ways these steps look at one. */
function showing(now: () => Shown[]) {
  const found = (look: () => Shown[]): unknown => ({
    look,
    first: () => found(() => look().slice(0, 1)),
    or: (other: { look: typeof look }) => found(() => [...look(), ...other.look()]),
    getByTestId: (id: string) => found(() => (look().length ? now().filter((x) => x.id === id) : [])),
    getByRole: () => found(() => []),
    getByText: (words: RegExp) => found(() => now().filter((x) => words.test(x.words ?? ""))),
    locator: (css: string) => found(() => now().filter((x) => css.includes(`[data-testid="${x.id}"]`) && !(x.off && css.includes(`:not([${x.off}`)))),
    isVisible: async () => look().length > 0,
    isEnabled: async () => !look()[0]?.off,
    innerText: async () => look()[0]?.words ?? "",
    click: async () => look()[0]?.pressed?.(),
    waitFor: async ({ state }: { state?: string } = {}) => assert.ok(state === "hidden" || look().length, "it isn't there"),
  });
  let waits = 0;
  return { ...(found(now) as object), waitForTimeout: async () => assert.ok(++waits < 100, "it waits for something that never comes") } as unknown as Page;
}
const tools = (says: { permissions: number; notes: string[] }) =>
  ({ screen: async () => {}, shot: async () => {}, note: (text: string) => void says.notes.push(text), permission: () => void says.permissions++ }) as unknown as StepTools;

describe("followPurchase", () => {
  it("gives the permission once, and waits while its button is busy, whichever way it says so", async () => {
    for (const off of ["disabled", "aria-disabled"] as const) {
      const says = { permissions: 0, notes: [] };
      let presses = 0;
      let looks = 0;
      const page = showing(() => {
        if (!presses) return [{ id: "authorize-step-action", pressed: () => void presses++ }];
        return ++looks < 20 ? [{ id: "authorize-step-action", off, pressed: () => void presses++ }] : [{ id: "buy-modal-complete" }];
      });
      await followPurchase(page, tools(says));
      assert.deepEqual([presses, says.permissions], [1, 1], off);
    }
  });
  it("fails with the words of the permission's own error", async () => {
    await assert.rejects(followPurchase(showing(() => [{ id: "authorize-step-error", words: "The signature was\n declined" }]), tools({ permissions: 0, notes: [] })), /the Shop said: The signature was declined/);
  });
});

describe("a figure that the Shop shows", () => {
  it("is the first number, whole, whatever is around it", () => {
    assert.deepEqual(["Buy with Credits 6 6 Credits", "1,234 Credits", "0.87"].map(figure), [6, 1234, 0.87]);
    assert.ok(Number.isNaN(figure("—")));
  });
  it("is a price only when there is one, over zero", () => {
    assert.deepEqual(["Buy with Credits 6 6 Credits", "0.87"].map(priceIn), [6, 0.87]);
    for (const none of ["—", "", "0 Credits"]) assert.throws(() => priceIn(none), /shows no price/);
  });
});

describe("what the Shop says of a token's listing and offers", () => {
  const [ITEMS, B] = ["cc", "bb"].map((x) => `0x${x.repeat(20)}`) as [string, string];
  const token = { contract: ITEMS, tokenId: "7" };
  const nft = { contractAddress: ITEMS, tokenId: "7" };
  const open = { price: "5", status: "open" };
  const says = (t: TestContext, body: unknown, status = 200) => void t.mock.method(globalThis, "fetch", async () => Response.json(body, { status }));
  const sale = () => saleOf("https://testnet.example.com", token);
  const bids = () => bidsOf("https://testnet.example.com", token, B.toUpperCase().replace("0X", "0x"));
  it("is a price, or that there is none", async (t) => {
    says(t, { data: [{ nft, order: open }] });
    assert.equal(await sale(), "5");
    says(t, { data: [{ nft, order: null }] });
    assert.equal(await sale(), null);
    says(t, { data: { results: [{ ...nft, ...open, bidder: B }, { ...nft, ...open, bidder: ITEMS }] } });
    assert.deepEqual(await bids(), ["5"]);
    says(t, { data: { results: [{ ...nft, ...open, bidder: ITEMS }] } });
    assert.deepEqual(await bids(), []);
    says(t, { data: { results: [] } });
    assert.deepEqual(await bids(), []);
  });
  it("is nothing while it doesn't answer, or doesn't know the token", async (t) => {
    says(t, {}, 503);
    assert.deepEqual([await sale(), await bids()], [undefined, undefined]);
    says(t, { data: [] });
    assert.equal(await sale(), undefined);
  });
  it("is never that there is none at an answer that doesn't say it", async (t) => {
    for (const bad of [{}, { data: null }, { data: [{}] }, { data: [{ nft }] }, { data: [{ nft, order: {} }] }, { data: [{ nft, order: { price: "5" } }] }, { data: [{ nft, order: { ...open, status: "sold" } }] }, { data: [{ nft, order: { ...open, price: 5 } }] }, { data: [{ nft: { ...nft, tokenId: "8" }, order: null }] }, { data: [{ nft: { ...nft, contractAddress: [ITEMS] }, order: null }] }]) {
      says(t, bad);
      await assert.rejects(sale(), /the site/, JSON.stringify(bad));
    }
    for (const bad of [{}, { data: {} }, { data: { results: {} } }, { data: { results: [{}] } }, ...[{ price: "5", status: undefined }, { bidder: null }, { bidder: [B] }, { bidder: "nobody" }, { tokenId: "8" }, { contractAddress: B }, { contractAddress: [ITEMS] }, { bidder: ITEMS, status: "sold" }].map((other) => ({ data: { results: [{ ...nft, ...open, bidder: B, ...other }] } }))]) {
      says(t, bad);
      await assert.rejects(bids(), /the site/, JSON.stringify(bad));
    }
  });
});
