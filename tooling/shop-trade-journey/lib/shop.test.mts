import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { figure, priceIn, followPurchase } from "./shop.mts";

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
