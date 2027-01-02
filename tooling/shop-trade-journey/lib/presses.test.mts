import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { onPresses, pressNow, within, type Box } from "./presses.mts";

const box = { x: 10.4, y: 20, width: 100, height: 40 };

/** A page with one element, whose class keeps what it was told. */
function fake(over: { shows?: () => Promise<void>; enabled?: () => boolean; place?: Box | null; now?: () => void } = {}) {
  const calls: string[] = [];
  const given: unknown[] = [];
  class Element {
    page() { return page; }
    async waitFor() { calls.push("waitFor"); await over.shows?.(); }
    async isEnabled() { return over.enabled?.() ?? true; }
    async scrollIntoViewIfNeeded() { calls.push("scroll"); }
    async boundingBox() { return over.place === undefined ? box : over.place; }
    async click(options?: Record<string, unknown>) { calls.push("click"); given.push(options); }
  }
  const element = new Element();
  const page = { locator: () => element, viewportSize: () => ({ width: 1440, height: 900 }), waitForTimeout: async () => {} } as unknown as Page;
  return { page, element, calls, given };
}

test("a press is pictured just before it, with the place it lands on", async () => {
  const { page, element, calls } = fake();
  const seen: Box[] = [];
  onPresses(page, async (at) => { calls.push("picture"); seen.push(at); });
  await element.click();
  assert.deepEqual(calls, ["waitFor", "scroll", "picture", "click"]);
  assert.deepEqual(seen, [{ x: 10, y: 20, width: 100, height: 40 }]);
});

test("a press keeps its own options and no more than its time", async () => {
  const { page, element, given } = fake();
  onPresses(page, async () => {});
  await element.click({ timeout: 5_000, button: "right" });
  const { timeout, ...rest } = given[0] as { timeout: number };
  assert.deepEqual(rest, { button: "right" });
  assert.ok(timeout > 4_000 && timeout <= 5_000, String(timeout));
});

test("the press happens once, also when its picture fails or nothing of it shows", async () => {
  for (const over of [{}, { place: null }, { place: { x: 2_000, y: 0, width: 5, height: 5 } }]) {
    const { page, element, calls } = fake(over);
    onPresses(page, async () => { throw new Error("no picture"); });
    await element.click();
    assert.equal(calls.filter((c) => c === "click").length, 1);
  }
});

test("an element that never shows is not pressed, and fails with its own error", async () => {
  const { page, element, calls } = fake({ shows: async () => { throw new Error("it never showed"); } });
  onPresses(page, async () => {});
  await assert.rejects(element.click(), /it never showed/);
  assert.ok(!calls.includes("click"));
});

test("a button that is off is pictured once it is on", async () => {
  let asks = 0;
  const { page, element, calls } = fake({ enabled: () => ++asks > 3 });
  onPresses(page, async () => void calls.push("picture"));
  await element.click();
  assert.equal(asks, 4);
  assert.deepEqual(calls.slice(-2), ["picture", "click"]);
});

test("a press waits only so long for its picture, which then knows that it is late", async () => {
  const { page, element, calls } = fake();
  let late: (() => boolean) | undefined, done = () => {};
  const held = new Promise<void>((go) => { done = go; });
  onPresses(page, async (_at, isLate) => { late = isLate; assert.equal(isLate(), false); await held; }, 20);
  await element.click();
  assert.equal(calls.at(-1), "click");
  assert.equal(late!(), true);
  done();
});

test("a press right after a check has no picture, and the next one of the same page does", async () => {
  const { page, element, calls, given } = fake();
  onPresses(page, async () => void calls.push("picture"));
  await pressNow(element as never, { timeout: 5_000 });
  assert.deepEqual(calls, ["click"]);
  assert.deepEqual(given, [{ timeout: 5_000 }]);
  const again = Object.create(Object.getPrototypeOf(element)) as typeof element;
  await again.click();
  assert.deepEqual(calls.slice(-2), ["picture", "click"]);
});

test("a trial, a forced press and a page that is no longer watched are left alone", async () => {
  const { page, element, calls } = fake();
  const stop = onPresses(page, async () => void calls.push("picture"));
  await element.click({ trial: true });
  await element.click({ force: true });
  stop();
  await element.click();
  assert.deepEqual(calls, ["click", "click", "click"]);
});

test("watching a page again doesn't picture a press twice", async () => {
  const { page, element, calls } = fake();
  onPresses(page, async () => void calls.push("first"));
  onPresses(page, async () => void calls.push("second"));
  await element.click();
  assert.deepEqual(calls.filter((c) => c !== "waitFor" && c !== "scroll"), ["second", "click"]);
});

test("only what shows in the window is marked", () => {
  const view = { width: 100, height: 100 };
  assert.deepEqual(within({ x: -10, y: 90, width: 30, height: 30 }, view), { x: 0, y: 90, width: 20, height: 10 });
  assert.equal(within({ x: 0, y: 100, width: 30, height: 30 }, view), undefined);
  assert.equal(within(null, view), undefined);
  assert.equal(within(box, null), undefined);
});
