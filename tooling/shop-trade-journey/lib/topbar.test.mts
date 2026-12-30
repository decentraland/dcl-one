import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { barAfter, barVerdict, inBar, type Shown } from "./topbar.mts";

const seen = (...figures: [at: number, mana: string, page?: number][]): Shown[] => figures.map(([at, mana, page = 1]) => ({ at, mana, page }));
const verdict = (bar: Shown[]) => barVerdict(barAfter(bar, 100, "2"), "2", 30_000, 60_000);

describe("inBar", () => {
  it("cuts to the hundredth", () => assert.deepEqual([3_929n, 2_000n, 1_234_567n, 0n].map((m) => inBar(m * 10n ** 15n)), ["3.92", "2", "1,234.56", "0"]));
});

describe("the top bar after a purchase", () => {
  it("says when the new figure came", () => assert.equal(verdict(seen([0, "3"], [1_600, "2"])), "The top bar went from 3 to 2 MANA 1.5 s after the Shop said the purchase was complete"));
  it("takes one that came before the Shop said so", () => assert.match(verdict(seen([0, "3"], [90, "2"])), /from 3 to 2 MANA by the time/));
  it("fails on one that came too late", () => assert.throws(() => verdict(seen([0, "3"], [41_100, "2"])), /41\.0 s after .*, over the limit of 30\.0 s/));
  it("fails on one that never came", () => assert.throws(() => verdict(seen([0, "3"])), /still showed 3 MANA 1 min 0 s after/));
  it("takes no figure of another document, before or after it", () => assert.throws(() => verdict(seen([0, "2", 0], [50, "3"], [200, "2", 2])), /still showed 3 MANA/));
  it("can't tell when the page showed that figure from the start", () => assert.throws(() => verdict(seen([0, "3", 0], [50, "2"])), /can't tell/));
  it("fails when the old figure came back", () => assert.throws(() => verdict(seen([0, "3"], [90, "2"], [200, "3"])), /still showed 3 MANA/));
  it("fails when the bar showed nothing", () => assert.throws(() => verdict([]), /showed no MANA/));
});
