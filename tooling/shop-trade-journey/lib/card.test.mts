import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chargesNobody, formOf, noReceipts, ordersPacks } from "./card.mts";
import { untraced } from "./evidence.mts";
import type { Person } from "./scenarios.mts";

const TEST = "https://checkout.stripe.com/c/pay/cs_test_a1B2c3";
const LIVE = "https://checkout.stripe.com/c/pay/cs_live_a1B2c3";

describe("a card page", () => {
  it("charges nobody only in Stripe's test mode", () => {
    for (const url of [TEST, `${TEST}#fidkdWxOYHwn`]) assert.ok(chargesNobody(new URL(url)), url);
    for (const url of [LIVE, "https://checkout.stripe.com/c/pay/cs_test_", `${LIVE}?back=/cs_test_a1`, "http://checkout.stripe.com/c/pay/cs_test_a1", "https://checkout.stripe.com.example/c/pay/cs_test_a1", "https://pay.example/c/pay/cs_test_a1"])
      assert.ok(!chargesNobody(new URL(url)), url);
  });

  it("needs an address for its receipts, from the settings file too", async () => {
    const { E2E_ENV_FILE: file, E2E_INBOX_ADDRESS: address } = process.env;
    const dir = mkdtempSync(join(tmpdir(), "card-"));
    try {
      delete process.env.E2E_ENV_FILE;
      delete process.env.E2E_INBOX_ADDRESS;
      assert.match((await noReceipts()) ?? "", /E2E_INBOX_ADDRESS/);
      process.env.E2E_ENV_FILE = join(dir, "e2e.env");
      writeFileSync(process.env.E2E_ENV_FILE, "E2E_INBOX_ADDRESS=tests@example.com\n");
      assert.equal(await noReceipts(), null);
    } finally {
      for (const [name, was] of [["E2E_ENV_FILE", file], ["E2E_INBOX_ADDRESS", address]] as const) was === undefined ? delete process.env[name] : (process.env[name] = was);
      rmSync(dir, { recursive: true });
    }
  });

  /** What a window that orders packs does with a request. */
  const doneWith = async (url: string, { navigates = true, top = true } = {}) => {
    const routes: [(url: URL) => boolean, (route: unknown) => Promise<unknown>][] = [];
    const frame = {};
    const page = { mainFrame: () => frame, route: async (m: (typeof routes)[0][0], h: (typeof routes)[0][1]) => void routes.unshift([m, h]) };
    await ordersPacks({ page } as unknown as Person);
    assert.ok(untraced.has(page as never), "no trace is kept of it");
    const did: string[] = [];
    const does = (what: string) => async () => void did.push(what);
    const route = { request: () => ({ url: () => url, isNavigationRequest: () => navigates, frame: () => (top ? frame : {}) }), continue: does("goes"), fallback: does("falls back"), abort: does("is cut") };
    await routes.find(([m]) => m(new URL(url)))?.[1](route);
    return did[0] ?? "isn't looked at";
  };
  it("is the only one that a window which orders packs opens, whatever else that page asks for", async () => {
    assert.equal(await doneWith("https://shop.example/shop-api/v1/pack-orders"), "goes");
    assert.equal(await doneWith(TEST), "falls back");
    assert.equal(await doneWith(LIVE), "is cut");
    assert.equal(await doneWith("https://js.stripe.com/v3", { navigates: false }), "falls back");
    assert.equal(await doneWith("https://js.stripe.com/v3/frame.html", { top: false }), "falls back");
    assert.equal(await doneWith("https://shop.example/shop-api/v1/credit-authorizations"), "isn't looked at");
  });

  it("has its form in the one frame of Stripe's that shows a button to pay", async () => {
    const frame = (url: string, shows: () => Promise<boolean>) => ({ url: () => url, getByTestId: (id: string) => ({ isVisible: () => (assert.equal(id, "payment-form-submit-button"), shows()) }) });
    const [yes, no, gone] = [async () => true, async () => false, async (): Promise<boolean> => { throw new Error("the frame was detached"); }];
    const form = frame("https://js.stripe.com/v3/form.html", yes);
    const others = [frame("", yes), frame(TEST, yes), frame("https://js.stripe.com.example/v3/form.html", yes), frame("https://js.stripe.com/v3/metrics.html", no), frame("https://js.stripe.com/v3/old.html", gone)];
    const of = (frames: object[]) => formOf({ frames: () => frames } as never);
    assert.equal(await of([...others, form]), form);
    assert.equal(await of(others), undefined);
  });
});
