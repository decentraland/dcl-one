import { expect, it, vi } from "vitest";

import { noteEndedCredits, returningCredits, subscribeEndedCredits } from "./endedCredits";

const purchase = (salt: string | null, credits: number) => ({ salt, credits, releasesAtSeconds: null, contractAddress: null, itemId: null });

it("counts only the purchases that ended, whatever case their ids come in", () => {
  const held = { credits: 30, purchases: [purchase("0xAA", 12), purchase("0xbb", 10), purchase(null, 8)] };
  expect(returningCredits(held, new Set(["0xaa"]))).toEqual({ credits: 12, purchases: 1 });
  expect(returningCredits(held, new Set(["0xaa", "0xbb"]))).toEqual({ credits: 22, purchases: 2 });
  expect(returningCredits(held, new Set(["0xcc"]))).toBeNull();
  expect(returningCredits(undefined, new Set(["0xaa"]))).toBeNull();
});

it("never says more than the node holds", () => {
  expect(returningCredits({ credits: 12, purchases: [purchase("0xaa", 7), purchase("0xbb", 6)] }, new Set(["0xaa", "0xbb"]))).toEqual({ credits: 12, purchases: 2 });
});

it("a listener that fails keeps nothing from the others", () => {
  const heard = vi.fn();
  const offBroken = subscribeEndedCredits(() => {
    throw new Error("storage full");
  });
  const off = subscribeEndedCredits(heard);
  noteEndedCredits(["0xDD"]);
  offBroken();
  off();
  expect(heard.mock.calls).toEqual([[["0xdd"]]]);
});
