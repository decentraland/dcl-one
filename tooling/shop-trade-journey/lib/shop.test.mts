import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { choosesToPayFee, listingWarning, figure, priceIn, followPurchase } from "./shop.mts";

/** Something a page shows. `off`: how a button says that it can't be pressed. */
type Shown = { id: string; label?: string; words?: string; off?: "disabled" | "aria-disabled"; pressed?: () => void };
/** A page that shows what `now` says, for the few ways these steps look at one. */
function showing(now: () => Shown[]) {
  const found = (look: () => Shown[]): unknown => ({
    look,
    filter: ({ hasText }: { hasText: RegExp }) => found(() => look().filter(x => hasText.test(x.words ?? ""))),
    first: () => found(() => look().slice(0, 1)),
    or: (other: { look: typeof look }) => found(() => [...look(), ...other.look()]),
    getByTestId: (id: string) => found(() => (look().length ? now().filter((x) => x.id === id) : [])),
    getByRole: (role: string, opts?: { name: string }) => found(() =>
      role === "button" && look().length ? now().filter(x => x.id === "button" && (x.label ?? x.words) === opts?.name && !x.off) : []),
    getByText: (words: RegExp) => found(() => now().filter((x) => words.test(x.words ?? ""))),
    locator: (css: string) => found(() => now().filter((x) => css.includes(`[data-testid="${x.id}"]`) && !(x.off && css.includes(`:not([${x.off}`)))),
    isVisible: async () => {
      assert.ok(look().length <= 1, "more than one matching element");
      return look().length > 0;
    },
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

describe("a listing changed during review", () => {
  const see = tools({ permissions: 0, notes: [] });
  const moved = "Nothing was listed. Store 1 isn't in this account anymore.";
  const error = (words: string, button = "Close") => showing(() => [
    { id: "shop-sell" }, { id: "buy-error", words }, { id: "button", label: "Close" }, { id: "button", words: button },
  ]);
  it("recognises the ownership check only after the sale to B", async () => {
    assert.equal(await listingWarning(error(moved.replace("Store 1", "Store\n1")), see, true), moved);
    await assert.rejects(listingWarning(error(moved), see, false), /isn't in this account/);
    await assert.rejects(listingWarning(error(moved, "Dismiss"), see, true), /isn't in this account/);
    await assert.rejects(listingWarning(error(moved, "Try again"), see, true), /isn't in this account/);
    await assert.rejects(listingWarning(error("Nothing was listed. Try again in a moment."), see, true), /Try again/);
  });
  it("still reads the changed and blocked states", async () => {
    for (const id of ["shop-sell-changed", "shop-sell-blocked"]) {
      assert.equal(await listingWarning(showing(() => [{ id, words: "Listing changed" }]), see, false), "Listing changed");
    }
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

describe("a purchase that the relay won't send", () => {
  const see = tools({ permissions: 0, notes: [] });
  /** The Shop's question, whose buttons are there from the start. `sends`: the wallet sends without waiting for the choice. */
  const asked = (sends = false) => {
    let sent = 0, chosen = 0, bought!: () => void;
    const page = showing(() => chosen ? [] : [{ id: "purchase-pays" }, { id: "button", label: "Try again later" }, { id: "button", label: "Pay the fee yourself", pressed: () => { chosen++; sent++; bought(); } }]);
    return { page, sent: () => sent, chosen: () => chosen, buy: () => new Promise<void>((resolve) => { bought = resolve; if (sends) sent++; }) };
  };
  it("is sent only after the buyer chooses to pay the fee, once", async () => {
    const one = asked();
    await choosesToPayFee(one.page, see, one.sent, one.buy);
    assert.deepEqual([one.sent(), one.chosen()], [1, 1]);
  });
  it("fails when the wallet sends before the choice", async () => {
    const one = asked(true);
    await assert.rejects(choosesToPayFee(one.page, see, one.sent, one.buy), /before the buyer chose/);
    assert.equal(one.chosen(), 0);
  });
  it("fails when nobody is asked, and keeps the purchase's own error", async () => {
    await assert.rejects(choosesToPayFee(showing(() => []), see, () => 0, async () => {}), /without asking/);
    await assert.rejects(choosesToPayFee(showing(() => []), see, () => 0, async () => { throw new Error("nothing was bought"); }), /nothing was bought/);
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
