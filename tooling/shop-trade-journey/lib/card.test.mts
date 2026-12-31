import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindTestOrder, chargesNobody, formOf, leavesCardPage, noReceipts, ordersPacks, paysByCard, tellsAt } from "./card.mts";
import { pictured, untraced } from "./evidence.mts";
import type { Person } from "./scenarios.mts";

const TEST = "https://checkout.stripe.com/c/pay/cs_test_a1B2c3";
const LIVE = "https://checkout.stripe.com/c/pay/cs_live_a1B2c3";

describe("a card page", () => {
  it("charges nobody only in Stripe's test mode", () => {
    for (const url of [TEST, `${TEST}#fidkdWxOYHwn`]) assert.ok(chargesNobody(new URL(url)), url);
    for (const url of [LIVE, "https://checkout.stripe.com/c/pay/cs_live_a1/cs_test_a1", "https://checkout.stripe.com/other/cs_test_a1", "https://checkout.stripe.com:8443/c/pay/cs_test_a1", "https://checkout.stripe.com/c/pay/cs_test_", `${LIVE}?back=/cs_test_a1`, "http://checkout.stripe.com/c/pay/cs_test_a1", "https://checkout.stripe.com.example/c/pay/cs_test_a1", "https://pay.example/c/pay/cs_test_a1"])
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
      assert.equal(tellsAt(), "tests+notify@example.com");
    } finally {
      for (const [name, was] of [["E2E_ENV_FILE", file], ["E2E_INBOX_ADDRESS", address]] as const) was === undefined ? delete process.env[name] : (process.env[name] = was);
      rmSync(dir, { recursive: true });
    }
  });

  const SHOP = "https://shop.example";
  type Matcher = (url: URL) => boolean;
  /** A window that orders packs. `asks`: what becomes of a request; `orders`: what becomes of an order that the site answers with `url`. */
  async function buying() {
    const routes: [Matcher, (route: unknown) => Promise<unknown>][] = [];
    const told: ((request: unknown) => void)[] = [];
    const top = { parentFrame: () => null };
    const frames = { top, frame: { parentFrame: () => top }, window: { parentFrame: () => null } };
    let at = SHOP;
    const inside: string[] = [];
    const did = { clicks: 0, whenFound: () => {}, whenClicked: () => {} };
    const back = { elementHandle: async () => (did.whenFound(), { click: async () => (did.clicks++, did.whenClicked()) }) };
    const page = {
      mainFrame: () => top, video: () => null, url: () => at, frames: () => [at, ...inside].map((url) => ({ url: () => url })),
      goto: async (url: string) => void (at = url), getByRole: () => ({ first: () => back }),
    };
    const context = { route: async (m: Matcher, h: (typeof routes)[0][1]) => void routes.unshift([m, h]), on: (_: string, f: (typeof told)[0]) => void told.push(f), pages: () => [page] };
    const x = { page, context } as unknown as Person;
    await ordersPacks(x, SHOP);
    const request = (url: string, { from = "top", navigates = true, method = "GET", redirected = false } = {}) => ({
      url: () => url, method: () => method, isNavigationRequest: () => navigates, frame: () => frames[from as "top"], redirectedFrom: () => (redirected ? {} : null),
    });
    const asks = async (url: string, o: Parameters<typeof request>[1] = {}, answer: object = {}) => {
      let did = "goes on";
      const next = [...routes.filter(([m]) => m(new URL(url)))];
      const run = async (): Promise<void> => {
        const handler = next.shift()?.[1];
        await handler?.({
          request: () => request(url, o), fallback: run, abort: async () => void (did = "is cut"), fulfill: async () => void (did = "is answered"),
          fetch: async () => ({ ok: () => true, json: async () => answer }),
        });
      };
      await run();
      return did;
    };
    return {
      x, asks, inside, did,
      shows: (...urls: string[]) => ([at] = urls, inside.splice(0, inside.length, ...urls.slice(1)), pictured.get(x.page)!()),
      orders: (url: string, path = "/shop-api/v1/pack-orders") => asks(`${SHOP}${path}`, { navigates: false, method: "POST" }, { url }),
      redirects: (url: string, from = "top") => told.forEach((f) => f(request(url, { redirected: true, from }))),
      leaves: async (url: string) => ((at = url), leavesCardPage(x).then(() => "leaves", (e: Error) => e.message)),
    };
  }
  const STRAYED = /isn't the test one of its order/;
  it("opens only for the order that the site just gave", async () => {
    const { x, asks, orders, leaves } = await buying();
    assert.ok(untraced.has(x.page), "no trace is kept of it");
    assert.equal(await orders(TEST), "is answered");
    assert.equal(await asks(TEST), "goes on");
    assert.equal(await leaves(TEST), "leaves");
    assert.equal(await asks(`${SHOP}/shop/credits`), "goes on");
    assert.equal(await asks("https://js.stripe.com/v3/frame.html#cs_test_a1", { from: "frame" }), "goes on");
    assert.equal(await asks("https://js.stripe.com/v3", { navigates: false }), "goes on");
    assert.equal(await asks(TEST.replace("a1B2c3", "other")), "is cut");
    assert.match(await leaves(TEST), STRAYED);
  });
  it("never opens another page that takes a payment, wherever it is asked for", async () => {
    for (const [url, from] of [
      [LIVE, "top"], ["https://pay.example/c/pay/cs_test_a1B2c3", "top"], ["https://elsewhere.example/", "top"], [TEST, "window"], [LIVE, "window"],
      [LIVE, "frame"], [TEST, "frame"], ["https://pay.example/c/pay/cs_live_a1", "frame"], ["https://buy.stripe.com/a1", "frame"],
    ] as const) {
      const { asks, orders, leaves } = await buying();
      await orders(TEST);
      assert.equal(await asks(url, { from }), "is cut", `${url} in a ${from}`);
      assert.match(await leaves(TEST), STRAYED);
    }
  });
  it("is checked before the Shop learns of it, for a new order and for one that goes on", async () => {
    for (const path of ["/shop-api/v1/pack-orders", "/shop-api/v1/pack-orders/ord_1/resume", "/credits/credits/checkout"]) {
      for (const url of [LIVE, "https://pay.example/c/pay/cs_test_a1", "https://checkout.stripe.com/c/pay/cs_live_a/cs_test_a1", "https://checkout.stripe.com/x/y/cs_test_a1", ""]) {
        const { orders, leaves } = await buying();
        assert.equal(await orders(url, path), "is cut", url);
        assert.match(await leaves(TEST), STRAYED);
      }
    }
  });
  it("ends the visit once a redirect leads to another one, before, while and after its way back is looked for", async () => {
    for (const when of ["before", "whenFound", "whenClicked"] as const) {
      const { x, orders, redirects, leaves, did } = await buying();
      await orders(TEST);
      if (when === "before") redirects(LIVE);
      else did[when] = () => redirects(LIVE);
      assert.match(await leaves(TEST), STRAYED);
      assert.equal(did.clicks, when === "whenClicked" ? 1 : 0, when);
      if (when !== "before") assert.equal(x.page.url(), "about:blank");
    }
  });
  it("stays the first that the site gave, whatever it gives later", async () => {
    const { asks, orders, leaves } = await buying();
    await orders(TEST);
    assert.equal(await orders(`${TEST}#another-ending`, "/shop-api/v1/pack-orders/ord_1/resume"), "is answered");
    assert.equal(await leaves(TEST), "leaves");
    assert.equal(await orders(`${TEST}4`, "/shop-api/v1/pack-orders/ord_1/resume"), "is cut");
    assert.equal(await asks(`${TEST}4`), "is cut");
    assert.match(await leaves(TEST), STRAYED);
  });
  it("is in no picture, nor is the Shop with something of anyone else's in it", async () => {
    const { orders, redirects, shows } = await buying();
    await orders(TEST);
    for (const urls of [[`${SHOP}/shop`], [`${SHOP}/shop`, "about:blank", "", `${SHOP}/preview`, "https://wearable-preview.decentraland.org/?item=1"]]) assert.equal(shows(...urls), true);
    for (const urls of [[TEST], ["about:blank"], [`${SHOP}/shop`, LIVE], [`${SHOP}/shop`, "https://js.stripe.com/v3/form.html"], [`${SHOP}/shop`, "https://pay.example/"], ["https://wearable-preview.decentraland.org/"]]) assert.equal(shows(...urls), false);
    redirects(LIVE, "frame");
    assert.equal(shows(`${SHOP}/shop`), false);
  });
  it("isn't filmed", async () => {
    await assert.rejects(ordersPacks({ page: { video: () => ({}) } } as unknown as Person, SHOP), /can't be filmed/);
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

  it("pays from an email account only while the field still holds the published test card", async () => {
    const was = process.env.E2E_INBOX_ADDRESS;
    process.env.E2E_INBOX_ADDRESS = "tests@example.com";
    try {
      for (const [shown, card, pays] of [["4242 4242 4242 4242", "pays", true], ["4242 4242 4242 4241", "pays", false], ["", "pays", false], ["hidden", "pays", false], ["4000 0000 0000 0002", "declined", false]] as const) {
        let at = TEST, clicks = 0;
        const filled: Record<string, string> = {};
        const element = (name: string) => ({
          isVisible: async () => name === "button" || name === "email" || name === "number" && shown !== "hidden",
          isChecked: async () => false, inputValue: async () => shown,
          elementHandle: async () => ({
            fill: async (value: string) => void (filled[name] = value),
            click: async () => { clicks++; at = `${SHOP}/shop/success`; },
          }),
        });
        const form = { url: () => "https://js.stripe.com/v3/form.html", getByTestId: () => element("button"),
          locator: (selector: string) => element(/name="(\w+)"/.exec(selector)![1]!), getByText: () => ({ first: () => element("declined") }) };
        const page = { url: () => at, video: () => null, frames: () => [form], goto: async () => {} } as never;
        bindTestOrder(page, SHOP, TEST);
        const tools = { wait: async (_: string, probe: () => Promise<unknown>) => probe() } as never;
        const paying = paysByCard({ page }, tools, card, "amoy-card");
        if (pays) await paying;
        else await assert.rejects(paying, /^Error: Expected the published test card$/);
        assert.equal(clicks, Number(pays), shown);
        assert.equal(filled.email, "tests+amoy-card@example.com");
      }
    } finally { was === undefined ? delete process.env.E2E_INBOX_ADDRESS : (process.env.E2E_INBOX_ADDRESS = was); }
  });
});
