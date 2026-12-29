import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Locator, Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { followPurchase, shortOfEth } from "./shop.mts";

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

describe("shortOfEth", () => {
  const FEE = { id: "fee", words: "ETH for the network fee, about 0.0001 ETH" };
  const read = async (shown: Shown[]) => {
    const { said, open } = await shortOfEth(showing(() => shown), tools({ permissions: 0, notes: [] }), showing(() => shown) as unknown as Locator);
    return [said, open];
  };
  it("takes the Shop's words that the ETH is short, and not the fee's own row", async () => {
    for (const words of ["You don't have enough ETH for the network fee", "You need 0.002 ETH more", "Add some ETH to pay the fee"]) assert.deepEqual(await read([FEE, { id: "note", words }]), [`The Shop says “${words}”`, false]);
    assert.deepEqual(await read([FEE, { id: "order-buy" }]), [null, true]);
  });
  it("tells a Buy that can be pressed from one that can't", async () => {
    const short = { id: "note", words: "You don't have enough ETH for the network fee" };
    assert.deepEqual((await read([short, { id: "order-buy" }]))[1], true);
    assert.deepEqual((await read([short, { id: "order-buy", off: "disabled" }]))[1], false);
  });
});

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
