import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ReadFailure } from "./stack-life.mts";
import type { Page, Route } from "playwright-core";
import type { Store } from "./stack-gateway.mts";
import { untilReload } from "./shop.mts";
import { scenarioFor, stepsFor, tradeJourney, tradeReport, type TradeEvidence } from "./stack-trade-journey.mts";
import type { Context, Step } from "./scenarios.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { toHex } from "viem";
import { tradeSource, tradeRead, tradeRequest, tradeNotices, guardedReads, tradeChain, tradeWallet } from "./stack-trade.mts";
import { clientAt, topUp } from "./funding.mts";
import { AMOY } from "./places.mts";
import { tradePath } from "./stack-intent.mts";
import { relayPath } from "./stack-send.mts";
import type { Notice } from "./notifications.mts";
import { planFor, tradeCases, type TradeId } from "./stack-plan.mts";

const sites = "https://127.0.0.1:8008";
const contract = toHex(1, { size: 20 });
const token = sites + "/shop/token/" + contract + "/1";
for (const id of ["UC-11b", "UC-18a"] as const) test(id + " admits only the acting main window on its exact page", () => {
  const bid = id === "UC-18a";
  const owner = bid ? "b" : "a";
  for (const who of ["a", "b"] as const) {
    const page = token + (who === "a" ? (bid ? "/bids" : "/sell") : "");
    const accept = who !== owner;
    const pass = (url = page, main = true, on = true, step = Number(accept)) =>
      tradeSource(id, sites, contract, who, url, main, on, step);
    assert.equal(pass(), accept ? relayPath : tradePath);
    for (const bad of [page + "/more", page + "?x", page.replace("8008","8009"), page.replace("127.0.0.1","192.0.2.1")])
      assert.throws(() => pass(bad));
    assert.throws(() => pass(page, false));
    assert.throws(() => pass(page, true, false));
    assert.throws(() => pass(page, true, true, Number(!accept)));
  }
});

test("each step of a case is asked and sent from its one page", () => {
  const offers = sites + "/shop/my-items?section=bids", cart = sites + "/shop/cart", settings = sites + "/shop/settings", store = sites + "/shop/my-store?tab=collections", itemPage = sites + "/shop/item/" + contract + "/0";
  const pages: Partial<Record<TradeId, [string, string][]>> = {
    "UC-13a": [["/sell", relayPath], ["/sell", tradePath]],
    "UC-14a": [["/sell", tradePath], ["/sell", relayPath], ["/sell", tradePath]],
    "UC-15a": [["/sell", tradePath], ["/cancel", relayPath]],
    "UC-16a": [["", relayPath], ["", tradePath]],
    "UC-17a": [["", tradePath], [offers, relayPath]],
    "UC-20a": [["/transfer", relayPath]],
    "UC-07b": [[cart, relayPath]], "UC-07e": [[cart, relayPath]], "UC-02a": [[itemPage, relayPath]],
    "UC-21a": [[settings, relayPath], [settings, relayPath], [settings, relayPath]],
    "UC-22a": [[store, relayPath], [store, tradePath]],
  };
  const all = ["", "/sell", "/cancel", "/bids", "/transfer"].map(path => token + path).concat(offers, cart, cart + "?x", sites + "/shop/my-items", offers + "&x", settings, settings + "?x", store, sites + "/shop/my-store", sites + "/shop/my-store?tab=discounts", itemPage, sites + "/shop/item/" + contract + "/1");
  for (const [id, steps] of Object.entries(pages) as [TradeId, [string, string][]][]) for (const [step, [path, sent]] of steps.entries()) {
    const page = [offers, cart, settings, store, itemPage].includes(path) ? path : token + path, { actor } = planFor(id)[step];
    const pass = (url: string, who = actor, n = step) => tradeSource(id, sites, contract, who, url, true, true, n);
    assert.equal(pass(page), sent);
    for (const url of all) if (url !== page) assert.throws(() => pass(url), id + " " + url);
    assert.throws(() => pass(page, actor === "a" ? "b" : "a"));
    assert.throws(() => pass(page, actor, steps.length));
  }
});

test("a case without a sale leaves only the notice of its offer, with the token's holder", () => {
  const bid = { id: "1", type: "bid_received", metadata: { title: "Bid Received", link: sites + "/shop/account?section=bids", price: String(10n ** 18n) } } as Notice;
  for (const id of ["UC-13a", "UC-14a", "UC-15a", "UC-16a", "UC-17a", "UC-20a", "UC-07b", "UC-21a", "UC-22a", "UC-02a", "UC-07e"] as const) {
    const { end, seller } = tradeCases[id], check = (a: Notice[], b: Notice[]) => tradeNotices(id, end, sites, contract, a, b);
    if (id === "UC-16a" || id === "UC-17a") {
      const [right, wrong] = seller === "a" ? [[[bid], []], [[], [bid]]] : [[[], [bid]], [[bid], []]];
      check(right[0], right[1]);
      assert.throws(() => check(wrong[0], wrong[1]));
      assert.throws(() => check([], []));
    } else {
      check([], []);
      assert.throws(() => check([bid], []));
      assert.throws(() => check([], [bid]));
    }
  }
});

for (const id of ["UC-11b", "UC-18a"] as const) test(id + " checks the window and phase before asking or submitting", async () => {
  const submitted: unknown[] = [], fulfilled: unknown[] = [];
  const gate: Pick<NonNullable<Store["gate"]>, "browserTrade" | "page"> = {
    browserTrade: true,
    page: () => async (who, input) => {
      submitted.push([who, input]);
      if ("params" in input) throw Error("reached signer");
      return { ok: true };
    },
  };
  const store = { collection: contract, gate, inboxes: { a: contract, b: contract } } as Store;
  const journey = tradeJourney(store, 8008, { id, revision: "local", api: 8009 }, { answered: 0, ethereum: 0 });
  const listing = id === "UC-11b";
  const maker = listing ? "a" : "b", taker = listing ? "b" : "a";
  const create = token + (listing ? "/sell" : ""), accept = token + (listing ? "" : "/bids");
  const frame = {};
  const page = (url: string) => ({ url: () => url, mainFrame: () => frame }) as Page;
  const headers = [{ name: "origin", value: sites }, { name: "content-type", value: "application/json" }];
  const route = (path: string, source = frame, redirected = false) => ({
    request: () => ({
      method: () => "POST", url: () => sites + path, frame: () => source, redirectedFrom: () => redirected ? {} : null,
      headersArray: async () => headers, postDataBuffer: () => Buffer.from("{}"),
    }),
    fulfill: async (reply: unknown) => { fulfilled.push(reply); },
  }) as Route;
  const refused = /Local trade refused/;
  await assert.rejects(journey.ask(maker, create, false, []), refused);
  await assert.rejects(journey.ask(taker, accept, true, []), refused);
  await assert.rejects(journey.ask(maker, create + "?other", true, []), refused);
  await assert.rejects(journey.intercept(maker, page(create), true, route(tradePath, {})), refused);
  await assert.rejects(journey.intercept(maker, page(create), false, route(tradePath)), refused);
  await assert.rejects(journey.intercept(maker, page(create), true, route(tradePath, frame, true)), refused);
  await assert.rejects(journey.intercept(taker, page(accept), true, route(relayPath)), refused);
  await assert.rejects(journey.intercept(maker, page(accept), true, route(tradePath)), refused);
  assert.deepEqual(submitted, []);
  assert.deepEqual(fulfilled, []);

  await assert.rejects(journey.ask(maker, create, true, ["draft"]), /reached signer/);
  assert.equal(await journey.intercept(maker, page(create), true, route(tradePath)), true);
  await assert.rejects(journey.ask(maker, create, true, []), refused);
  await assert.rejects(journey.intercept(maker, page(create), true, route(tradePath)), refused);
  await assert.rejects(journey.ask(taker, accept, true, ["accept"]), /reached signer/);
  assert.deepEqual(submitted, [[maker, { params: ["draft"] }], [maker, { headers: {}, body: {} }], [taker, { params: ["accept"] }]]);
  assert.deepEqual(fulfilled, [{ status: 201, json: { ok: true } }]);
});

test("only the existing read posts pass through without a trade ticket", () => {
  for (const path of ["/rpc/amoy", "/rpc/sepolia", "/shop-api/v1/purchase-offers", "/shop-api/v1/profiles/faces", "/content/entities/active"]) {
    assert.ok(tradeRead(sites, "POST", new URL(sites + path)));
    assert.ok(!tradeRead(sites, "POST", new URL(sites + path + "?x")));
  }
  for (const path of [relayPath, tradePath, "/local/publish", "/shop-api/v1/new-route", "/rpc/mainnet"])
    assert.ok(!tradeRead(sites, "POST", new URL(sites + path)));
});

test("trade requests have a bounded body, exact origin and one set of headers", () => {
  const headers = [{ name: "origin", value: sites }, { name: "content-type", value: "application/json" }];
  const parse = (h = headers, data = "{}", method = "POST", url = sites + tradePath) =>
    tradeRequest(sites, tradePath, method, url, h, Buffer.from(data));
  assert.deepEqual(parse(), { body: {}, headers: {} });
  for (const name of ["x-local-proof", "Origin", "x-identity-auth-chain-3", "content-encoding"])
    assert.throws(() => parse([...headers, { name, value: sites }]));
  assert.throws(() => parse(headers, "{}", "PUT"));
  assert.throws(() => parse(headers, "{}", "POST", sites + tradePath + "?x"));
  assert.throws(() => parse(headers, JSON.stringify("x".repeat(8192))));
  assert.throws(() => parse(headers, '{"a":1,"a":2}'));
});

test("both signed inboxes keep only the expected notices for this asset", () => {
  const link = sites + "/shop/contracts/" + contract + "/tokens/1";
  const notice = (type: string, title: string, url = link) =>
    ({ id: type, type, metadata: { title, link: url, price: String(10n ** 18n) } }) as Notice;
  const bid = notice("bid_received", "Bid Received", sites + "/shop/account?section=bids");
  const sold = notice("item_sold", "Item Sold"), accepted = notice("bid_accepted", "Bid Accepted");
  const verify = (a: Notice[], b: Notice[]) => tradeNotices("UC-18a", "sold", sites, contract, a, b);
  tradeNotices("UC-11b", "sold", sites, contract, [sold], []);
  tradeNotices("UC-18a", "open", sites, contract, [bid], []);
  verify([sold,bid], [accepted]);
  for (const extra of [bid, accepted, sold]) assert.throws(() => verify([sold, bid], [accepted, extra]));
  assert.throws(() => verify([sold], [accepted]));
  assert.throws(() => verify([sold, bid], []));
  for (const url of [new URL(link).pathname, link.replace("8008", "8009"), link.replace(contract, "another")])
    assert.throws(() => verify([bid, notice("item_sold", "Item Sold", url)], [accepted]));
  assert.throws(() => verify([bid, notice("item_sold", "Item Sold", link+"2")], [accepted]));
  assert.throws(() => verify([sold, notice("bid_received", "Bid Received", sites + "/shop")], [accepted]));
});

test("a missing or different RPC and direct wallet sends fail before any connection", async t => {
  let requests = 0, denied = 0;
  const trap = createServer((_,r) => { requests++; r.end("{}"); }).listen(0,"127.0.0.1");
  t.after(() => trap.close());
  await once(trap, "listening");
  const addr = trap.address();
  assert.ok(addr && typeof addr !== "string");
  const stop = () => { denied++; throw Error("blocked"); };
  const fetcher = guardedReads(sites, 8008, stop);
  const old = globalThis.fetch;
  globalThis.fetch = fetcher;
  try {
    for (const url of [undefined, "http://127.0.0.1:" + addr.port])
      await assert.rejects(clientAt(AMOY, url).getChainId());
    for (const path of ["/rpc/mainnet","/rpc/amoy?x","/rpc/sepolia","/rpc/amoy/"])
      await assert.rejects(fetcher(sites + path, { method: "POST" }));
    const chain = tradeChain(sites, 8008, stop);
    await assert.rejects(topUp(chain, "0x", [], stop));
    assert.throws(() => tradeChain(sites, 8009, stop));
    for (const actor of ["a","b"]) {
      const wallet = tradeWallet({}, stop);
      assert.throws(() => wallet.sendOwn({ to: contract, data: "0x" }));
      assert.throws(() => wallet.request({ method: "eth_accounts", params: [] }));
    }
  } finally { globalThis.fetch = old; }
  assert.ok(denied >= 10);
  assert.equal(requests, 0);
});

test("a stop on the local sign-in page saves a masked picture and a failed step", async () => {
  let url = sites + "/shop";
  const evidence: TradeEvidence = { answered: 0, ethereum: 0 };
  const page = {
    url: () => url,
    getByText: (match: RegExp) => match.test(contract),
    locator: (selector: string) => selector.includes("Account: "),
    async screenshot(options: { mask: boolean[]; style: string }) {
      assert.deepEqual(options.mask, [true, true]);
      assert.match(options.style, /iframe, input, textarea/);
      return Buffer.from("masked");
    },
  };
  const c = { sites, a: { name: "A", page }, b: { name: "B" } } as unknown as Context;
  const step = { part: "given", actor: "A", name: "Sign in" } as Step;
  const report = tradeReport("UC-18a", "fixture", c, "Offer", [step], evidence);
  try {
    await assert.rejects(report.record(step, async tools => {
      await tools.shot("Before pressing Sign in");
      url = sites + "/auth/login";
      await evidence.onStop!();
      for (url of [sites + "/auth/other", "https://192.0.2.1/auth/login"]) {
        await assert.rejects(evidence.onStop!());
      }
    }, true), /Local trade/);
    const [row] = JSON.parse(readFileSync(join(report.folder, "run.json"), "utf8")).steps;
    assert.equal(row.ok, false);
    assert.equal(row.shots.length, 2);
    for (const shot of row.shots) assert.equal(readFileSync(join(report.folder, shot.file), "utf8"), "masked");
  } finally {
    rmSync(dirname(dirname(report.folder)), { recursive: true, force: true });
  }
});

for (const id of Object.keys(tradeCases) as TradeId[]) test(id + " reports a permission only if its page asks for one, and once", async () => {
  const page = { url: () => sites + "/shop", getByText() {}, locator: () => ({}), screenshot: async () => Buffer.from("masked") };
  const c = { sites, a: { name: "A", page }, b: { name: "B", page: { url: () => "about:blank" } } } as unknown as Context;
  const step = { part: "when", actor: "A", name: "Act" } as Step;
  for (const times of [0, 1, 2]) {
    const report = tradeReport(id, "fixture", c, "Case", [step], { answered: 0, ethereum: 0 });
    try {
      const done = (async () => {
        await report.record(step, async s => { for (let i = 0; i < times; i++) s.permission(); });
        report.finish();
      })();
      if (times === Number(id === "UC-13a" || id === "UC-16a")) await done;
      else await assert.rejects(done);
    } finally {
      rmSync(dirname(dirname(report.folder)), { recursive: true, force: true });
    }
  }
});

test("the report of UC-21a says that a permission stayed on until a reload, without the page's words, and the case goes on", async () => {
  const page = { url: () => sites + "/shop", getByText() {}, locator: () => ({}), screenshot: async () => Buffer.from("masked") };
  const c = { sites, a: { name: "A", page }, b: { name: "B", page: { url: () => "about:blank" } } } as unknown as Context;
  const step = { part: "when", actor: "A", name: "Act" } as Step;
  for (const [id, said] of [["UC-21a", ["A permission that was already off stayed on the page as on until a reload."]], ["UC-18a", []]] as const) {
    const report = tradeReport(id, "fixture", c, "Case", [step], { answered: 0, ethereum: 0 });
    try {
      await report.record(step, async s => { s.note(untilReload + "private words"); s.note("another note"); });
      report.finish();
      const saved = readFileSync(join(report.folder, "run.json"), "utf8"), [row] = JSON.parse(saved).steps;
      assert.equal(row.ok, true);
      assert.deepEqual(row.notes.slice(1), said);
      assert.ok(!saved.includes("private words") && !saved.includes("another note"));
    } finally {
      rmSync(dirname(dirname(report.folder)), { recursive: true, force: true });
    }
  }
});

test("every case finds its steps, and one of them acts", () => {
  const c = { sites, gas: true, topup: "10", price: "1", item: { contract, itemId: "0" }, known: new Set(), a: { name: "A", wallet: {}, page: {} }, b: { name: "B", wallet: {}, page: {} } } as unknown as Context;
  for (const id of Object.keys(tradeCases) as TradeId[]) {
    const steps = stepsFor(id, c), act = steps.findIndex(x => x.part === "when"), create = steps.findIndex(x => x.part === "given" && x.asks);
    // The journey needs both in this order, and the first one only where setup gave the permissions.
    assert.ok(act >= 0 && create < act, id);
    assert.equal(create >= 0, tradeCases[id].permitted, id);
    assert.equal(steps[act].actor, planFor(id).at(-1)!.actor.toUpperCase(), id);
  }
  assert.throws(() => scenarioFor("UC-99z" as TradeId));
  // Only the creator's case leaves a step out: the last one, which takes its permission away again.
  for (const id of Object.keys(tradeCases) as TradeId[]) {
    const all = scenarioFor(id).steps(c).map(x => x.name), kept = stepsFor(id, c).map(x => x.name);
    assert.deepEqual(kept, id === "UC-22a" ? all.slice(0, -1) : all);
  }
  assert.equal(scenarioFor("UC-22a").steps(c).at(-1)!.part, "after");
});

test("the report names A and B by what each does in the case", async () => {
  const page = { url: () => sites + "/shop", getByText() {}, locator: () => ({}), screenshot: async () => Buffer.from("masked") };
  const c = { sites, a: { name: "A", page }, b: { name: "B", page: { url: () => "about:blank" } } } as unknown as Context;
  const step = { part: "when", actor: "A", name: "Act" } as Step;
  const expected: Record<TradeId, [string, string]> = {
    "UC-02a": ["buyer", "other account"], "UC-07e": ["buyer", "other account"], "UC-07b": ["buyer", "other account"], "UC-11b": ["seller", "buyer"], "UC-13a": ["buyer", "seller"], "UC-14a": ["seller", "buyer"], "UC-15a": ["seller", "buyer"],
    "UC-16a": ["buyer", "seller"], "UC-17a": ["seller", "buyer"], "UC-18a": ["seller", "buyer"], "UC-20a": ["sender", "receiver"], "UC-21a": ["holder", "other account"], "UC-22a": ["creator", "other account"],
  };
  for (const id of Object.keys(tradeCases) as TradeId[]) {
    const report = tradeReport(id, "fixture", c, "Case", [step], { answered: 0, ethereum: 0 });
    try {
      await report.record(step, async () => {});
      const { windows } = JSON.parse(readFileSync(join(report.folder, "run.json"), "utf8"));
      assert.deepEqual(windows.map((w: { role: string }) => w.role), expected[id], id);
    } finally {
      rmSync(dirname(dirname(report.folder)), { recursive: true, force: true });
    }
  }
});

for (const fault of ["slow", "read refused", "aborted", "stop during picture", "wrong origin", "still on login", "last picture"]) {
  test("sign-in pictures with " + fault, async () => {
    const evidence: TradeEvidence = { answered: 0, ethereum: 0 };
    const limits: (number | undefined)[] = [];
    let url = fault === "wrong origin" ? "https://192.0.2.1/shop" : sites + "/shop";
    const page = {
      url: () => url, getByText() {}, locator() { return {}; },
      async screenshot({ timeout }: { timeout?: number }) {
        limits.push(timeout);
        if (limits.length === 1) {
          if (fault === "slow") throw Object.assign(Error("private detail"), { name: "TimeoutError" });
          if (fault === "read refused") throw new ReadFailure("browser balance", "before login");
          if (fault === "aborted") throw new DOMException("interrupted", "AbortError");
          if (fault === "stop during picture") await evidence.onStop!();
        } else if (fault === "last picture") throw Error("strict capture");
        return Buffer.from("masked");
      },
    };
    const c = { sites, a: { name: "A", page }, b: { name: "B", page: { url: () => "about:blank" } } } as unknown as Context;
    const step = { part: "given", actor: "A", name: "Sign in" } as Step;
    const report = tradeReport("UC-11b", "fixture", c, "Listing", [step], evidence);
    try {
      const result = report.record(step, async s => {
        await s.shot("Before pressing Sign in");
        assert.notEqual(fault, "stop during picture", "the click must not go ahead");
        url = sites + "/auth/login";
        await s.shot("Wallet choice");
        await s.screen();
        if (fault !== "still on login") url = sites + "/shop/overview";
      }, true);
      if (fault === "slow") await result;
      else await assert.rejects(result, fault === "read refused" ? /Unexpected local read/ :
        fault === "aborted" ? /interrupted/ : fault === "stop during picture" ? /Local trade refused/ :
        fault === "last picture" ? /strict capture/ : /Unexpected capture page/);
      const [row] = JSON.parse(readFileSync(join(report.folder, "run.json"), "utf8")).steps;
      assert.equal(row.ok, fault === "slow");
      if (fault === "slow") {
        assert.deepEqual(limits, [1500, undefined]);
        assert.equal(row.shots.length, 1);
        assert.equal(row.notes.at(-1), "A sign-in picture couldn't be taken");
        assert.doesNotMatch(JSON.stringify(row), /private detail/);
      } else if (fault === "wrong origin") assert.equal(limits.length, 0);
    } finally {
      rmSync(dirname(dirname(report.folder)), { recursive: true, force: true });
    }
  });
}
