import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { onSomePage } from "./amoy-pages.mts";

/** A list of `pages`, whose rows change a few looks after its button is pressed: none at first, as while they load. `stuck`: they never do. */
function pagedList(pages: string[][], stuck = false) {
  let at = 0, asked = 0, looks = 0, presses = 0;
  const next = { count: async () => 1, first: () => next, isEnabled: async () => asked < pages.length - 1, click: async () => { asked++; presses++; looks = 0; } };
  const rows = { evaluateAll: async () => { if (!stuck && ++looks > 3) at = asked; return !stuck && at !== asked && looks === 3 ? "" : pages[at]!.join(" "); } };
  const list = { getByRole: () => next, locator: () => rows, page: () => ({ waitForTimeout: async () => {} }) } as unknown as Locator;
  const row = (name: string) => ({ isVisible: async () => pages[at]!.includes(name), waitFor: async () => {} }) as unknown as Locator;
  return { list, row, presses: () => presses };
}
test("the visitor finds a copy that is on a later page of the owners", async () => {
  const some = pagedList([["#1", "#2"], ["#3", "#4"], ["#5"]]);
  assert.equal(await onSomePage(some.list, some.row("#5")), true);
  assert.equal(some.presses(), 2);
});
test("it presses nothing for a copy on the first page, and stops at the last one", async () => {
  const some = pagedList([["#1"], ["#2"]]);
  assert.equal(await onSomePage(some.list, some.row("#1")), true);
  assert.equal(some.presses(), 0);
  assert.equal(await onSomePage(some.list, some.row("#9")), false);
  assert.equal(some.presses(), 1);
});
test("a page that never comes is not taken for the next one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const some = pagedList([["#1"], ["#2"]], true), page = some.list.page();
  some.list.page = () => ({ ...page, waitForTimeout: async () => t.mock.timers.tick(1000) }) as never;
  assert.equal(await onSomePage(some.list, some.row("#2")), false);
});
