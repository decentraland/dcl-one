import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Browser } from "playwright-core";
import { concatHex, encodeFunctionData, padHex, stringToHex, toHex, zeroHash, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TYPES } from "./staged.mts";
import { askedToSend, askedToSign, CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { cancelCall, cancelLeftOpen } from "./direct.mts";
import type { Context, Person } from "./scenarios.mts";
import { allSent, forwarding, leaked, lockWallet, openActor, passLogin, RELAY_MS, signIn, relayFull, switchAccount } from "./actor.mts";
import { emailDiagnostics, type EmailGuard } from "./email-gate.mts";
import { untraced } from "./evidence.mts";
import { PAGE_PROVIDER, WalletRefusal } from "./wallet.mts";

const KEY = `0x${"11".repeat(32)}` as const;
const SITE = "https://testnet.example.com";

it("keeps an isolated forward without a reply unknown and counts a confirmed result once", async () => {
  const { actor } = await opened(true, { singlePage: true });
  const recorded: string[] = [];
  actor.wallet.onDispatched = (hash, via) => {
    recorded.push(via + " " + hash);
    return () => {};
  };
  forwarding(actor);
  forwarding(actor)(504, {});
  forwarding(actor)(500, { ok: false, not_sent: true });
  forwarding(actor)(429, { code: "rate_limited", not_sent: false });
  const reply = forwarding(actor);
  assert.deepEqual(await allSent(actor, 10), [null, null, null, null]);
  const hash = "0x" + "12".repeat(32);
  reply(200, { txHash: hash });
  assert.deepEqual(recorded, ["relay " + hash]);
  assert.deepEqual(await allSent(actor, 10), [null, null, null, hash]);
});

it("waits for the answer of an isolated forward, and no longer once nothing came back", async () => {
  for (const status of [200, 0]) {
    const { actor } = await opened(true, { singlePage: true });
    const reply = forwarding(actor);
    let known = false;
    const sent = allSent(actor, 60_000).then(all => { known = true; return all; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(known, false);
    const hash = "0x" + "12".repeat(32);
    reply(status, status ? { txHash: hash } : undefined);
    assert.deepEqual(await sent, [status ? hash : null]);
  }
});

/** A window of a browser that opens nothing, and what became of each request its page made. */
async function opened(holds: boolean, options: { singlePage?: boolean; originalPageOnly?: boolean; inWorld?: boolean } = {}, key: typeof KEY = KEY) {
  type Route = { request: () => { method: () => string; url: () => string }; abort: () => void; fallback: () => void };
  const routes: { matches: (url: URL) => boolean; handler: (r: Route) => void }[] = [];
  type Source = { frame: { url: () => string; parentFrame?: () => unknown }; page: { mainFrame: () => unknown } };
  let toWallet!: (source: Source, req: { method: string }) => Promise<unknown>;
  const heard = new Map<string, (x: unknown) => void>();
  const main = { url: (): string => SITE };
  const page = { on: (event: string, hears: (x: unknown) => void) => void heard.set(event, hears), evaluate: async () => {}, mainFrame: () => main };
  const context = {
    setDefaultNavigationTimeout: () => {}, exposeBinding: async (_: string, to: typeof toWallet) => void (toWallet = to), addInitScript: async () => {}, newPage: async () => page,
    route: async (matches: (url: URL) => boolean, handler: (r: Route) => void) => void routes.push({ matches, handler }),
  };
  const actor = await openActor({ newContext: async () => context } as unknown as Browser, { name: "A", key, allowedTo: [], sites: SITE, holds, ...options });
  const ask = (method: string, path: string) => {
    let end = "sent";
    for (const { matches, handler } of routes) if (matches(new URL(path, SITE))) handler({ request: () => ({ method: () => method, url: () => `${SITE}${path}` }), abort: () => void (end = "cut off"), fallback: () => {} });
    return end;
  };
  /** The wallet's answer to a page at `url`, or to a frame of it. */
  const from = (url: string, main = true) => {
    const frame = { url: () => url };
    return toWallet({ frame, page: { mainFrame: () => (main ? frame : {}) } }, { method: "eth_chainId" });
  };
  /** A call that the page gives the relay, which then answers, or fails on its way, or neither. */
  const relays = (path = "/transactions", method = "POST", body?: object, { site = SITE, frame = main }: { site?: string; frame?: object } = {}) => {
    const request = { method: () => method, url: () => `${site}${path}`, postDataJSON: () => body, frame: () => frame };
    heard.get("request")!(request);
    return {
      request,
      answers: (status: number, body?: object) => heard.get("response")!({ request: () => request, status: () => status, json: async () => body ?? JSON.parse("<html>") }),
      fails: () => heard.get("requestfailed")!(request),
    };
  };
  return { actor, ask, from, relays, toWallet, page, main, routes };
}

it("records only complete transaction hashes from timeouts and never treats them as a receipt", async () => {
  const { actor } = await opened(false);
  const recorded: string[] = [];
  actor.wallet.onDispatched = (hash, via) => {
    recorded.push(via + " " + hash);
    return () => {};
  };
  const hash = "0x" + "b1".repeat(32);
  forwarding(actor)(500, { message: "transaction " + hash });
  forwarding(actor)(504, { message: "transaction " + hash + "ff" });
  forwarding(actor)(504, { message: "unrelated " + hash });
  forwarding(actor)(504, { txHash: hash });
  assert.deepEqual(await allSent(actor, 10), [null, null, null, null]);
  assert.deepEqual(recorded, ["unconfirmed " + hash]);
});

it("saves a named relay timeout for reconciliation without confirming a console payment", async t => {
  const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recordJourney } = await import("./evidence.mts");
  const dir = mkdtempSync(join(tmpdir(), "timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "transactions.json");
  const { actor, relays } = await opened(false);
  const other = (await opened(false)).actor;
  other.name = "B";
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(line));
  const journey = recordJourney(file, [actor, other]);
  const hash = "0x" + "4a".repeat(32);
  relays().answers(504, { message: "transaction " + hash + " may have been broadcast: private details" });
  await new Promise(resolve => setImmediate(resolve));
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  for (const { wallet } of [actor, other]) {
    await assert.rejects(wallet.beforePayment!(), new RegExp(hash));
    assert.throws(() => wallet.allows!({} as never), new RegExp(hash));
  }
  assert.ok(logs.some(line => /reconcile/i.test(line) && line.includes(hash)));
  assert.doesNotMatch(logs.join(" "), /private details/);
  assert.deepEqual(saved().unconfirmed, [{ hash, by: "the relay, for A" }]);
  assert.deepEqual(await allSent(actor, 10), [null]);
  assert.equal(actor.relay[0]!.hash, null);
  await assert.rejects(journey.settle(), /reconcile/i);
  assert.deepEqual(saved().tx, []);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private details/);
});

it("requires a fresh relay hash for a console cancellation and saves direct sends before dispatch", async t => {
  const { mkdtempSync, rmSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recordJourney } = await import("./evidence.mts");
  const { dispatch } = await import("./wallet.mts");
  const dir = mkdtempSync(join(tmpdir(), "console-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "transactions.json");
  const { actor, relays } = await opened(false);
  const journey = recordJourney(file, [actor]);
  const hash = "0x" + "ab".repeat(32);
  const cancellation = journey.expectRelay(actor);
  relays().answers(200, { txHash: hash });
  await cancellation();
  assert.equal(journey.tx[0]!.hash, hash);
  await assert.rejects(journey.expectRelay(actor)(), /relay/i);
  rmSync(file);
  mkdirSync(file);
  let sends = 0;
  await assert.rejects(dispatch("0x01", id => actor.wallet.onDispatched!(id, "wallet"), async () => {
    sends++;
    return "0x01";
  }));
  assert.equal(sends, 0);
  assert.deepEqual(journey.tx.map(t => t.hash), [hash]);
});

for (const kind of ["lost reply", "late hash", "ordinary error"]) it("checks the buyer before discount cleanup after " + kind, async t => {
  const { mkdtempSync, rmSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recordJourney } = await import("./evidence.mts");
  const dir = mkdtempSync(join(tmpdir(), "discount-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "transactions.json");
  const seller = await opened(false), buyer = await opened(false);
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => logs.push(message));
  const journal = recordJourney(file, [seller.actor, buyer.actor]);
  const error = new Error("checkout failed");
  let reply!: ReturnType<typeof buyer.relays>, cleanup = 0, authorized = 0, sends = 0;
  let warnedAtExit: boolean | undefined;
  const end = async () => {
    cleanup++;
    await seller.actor.wallet.beforePayment!();
    authorized++;
    sends++;
  };
  const failed = assert.rejects(async () => {
    try {
      await journal.during(async () => {
        reply = buyer.relays("/transactions-api/v1/transactions");
        if (kind === "lost reply") reply.fails();
        if (kind === "ordinary error") reply.answers(400, { ok: false, not_sent: true });
        throw error;
      });
    } finally {
      warnedAtExit = logs.some(line => /reconcile/i.test(line));
      await journal.cleanupDiscount(end);
    }
  }, e => e === error);
  const hash = "0x" + "cd".repeat(32);
  if (kind === "late hash") {
    await new Promise(resolve => setImmediate(resolve));
    const started = warnedAtExit !== undefined || cleanup > 0;
    mkdirSync(file);
    reply.answers(200, { txHash: hash });
    assert.equal(started, false);
  }
  await failed;
  assert.equal(warnedAtExit, kind !== "ordinary error");
  if (kind === "ordinary error") {
    assert.deepEqual([cleanup, authorized, sends, logs.length], [1, 1, 1, 0]);
  } else {
    assert.deepEqual([cleanup, authorized, sends], [0, 0, 0]);
    assert.ok(logs.some(line => /reconcile/i.test(line) && (kind !== "late hash" || line.includes(hash))));
    assert.ok(logs.some(line => /discount may still be live/i.test(line)));
  }
});

for (const late of [false, true]) it("stops both console wallets after a failed relay rename" + (late ? " during shutdown" : ""), async t => {
  const { mkdtempSync, rmSync, mkdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recordJourney } = await import("./evidence.mts");
  const dir = mkdtempSync(join(tmpdir(), "console-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "transactions.json");
  const { generatePrivateKey } = await import("viem/accounts");
  const seller = await opened(false), buyer = await opened(false, {}, generatePrivateKey());
  seller.actor.name = "seller";
  buyer.actor.name = "buyer";
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => logs.push(message));
  const journey = recordJourney(file, [seller.actor, buyer.actor]);
  const hash = "0x" + "9b".repeat(32);
  const cancel = seller.relays("/transactions-api/v1/transactions");
  mkdirSync(file);
  const closing = late && assert.rejects(journey.settle(), /reconcile/i);
  cancel.answers(200, { ok: true, txHash: hash });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(logs.some(message => message.includes(hash) && /reconcile/i.test(message)));
  rmSync(file, { recursive: true });
  if (closing) await closing;
  const { AMOY } = await import("./places.mts");
  const typed = JSON.stringify({ domain: { name: "MANA", chainId: AMOY.chain.id, verifyingContract: AMOY.mana },
    types: { MetaTransaction: [{ name: "nonce", type: "uint256" }] }, primaryType: "MetaTransaction", message: { nonce: "1" } });
  const ask = (a: typeof buyer.actor) => a.wallet.request({ method: "eth_signTypedData_v4", params: [a.wallet.address, typed] });
  await assert.rejects(journey.during(() => ask(buyer.actor)), /reconcile/i);
  assert.equal(buyer.actor.wallet.wanted.length, 0);
  for (const actor of [buyer.actor, seller.actor]) {
    await assert.rejects(ask(actor), WalletRefusal);
    assert.match(actor.wallet.wanted.at(-1)!.why!, /reconcile/i);
    assert.equal(actor.wallet.bound.length, 0);
  }
  await assert.rejects(journey.settle(), /reconcile/i);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).tx, [{ by: "the relay, for seller", hash }]);
});

for (const end of ["page closed", "request failed first", "answered twice", "write failed"]) it("records the checkout relay reply before fulfillment — " + end, async t => {
  const { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { Evidence } = await import("./evidence.mts");
  const { protectWorldBuy } = await import("./world-settlement.mts");
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { actor, relays, routes, main } = await opened(false);
  Object.assign(main, { url: () => SITE });
  Object.assign(actor.context, { tracing: { start: async () => {}, stop: async () => {} }, close: async () => {} });
  Object.assign(actor.page, { video: () => null, waitForLoadState: async () => {}, screenshot: async () => Buffer.of() });
  const a = Object.assign(actor, { address: actor.wallet.address, key: KEY });
  const gate = await protectWorldBuy(a, SITE);
  const evidence = new Evidence(dir, { scenario: "checkout", uc: "checkout", title: "Checkout", site: SITE, commit: "abc",
    startedAt: new Date().toISOString(), endedAt: null, planned: [{ name: "pay", part: "when" }],
    windows: [{ name: "A", role: "buyer", address: "" }], steps: [] }, async () => {}, 1);
  let stop = "";
  await evidence.film([a], reason => { stop = reason; });
  const hash = "0x" + "23".repeat(32);
  const file = join(dir, "run.json"), temp = file + ".tmp";
  let before: string | undefined;
  const pay = evidence.step("pay", "A", async () => {
    gate.startStore();
    gate.queue({ to: a.address, data: "0xaa", nonce: 0n, call: "0x" });
    const call = relays("/transactions-api/v1/transactions", "POST", { transactionData: { from: a.address, params: [a.address, "0xaa"] } });
    Object.assign(call.request, { redirectedFrom: () => null });
    if (end === "request failed first") call.fails();
    if (end === "write failed") mkdirSync(temp);
    await routes.at(-1)!.handler({
      request: () => call.request,
      fetch: async () => ({ ok: () => true, status: () => 200, json: async () => ({ txHash: hash }) }),
      fulfill: async () => {
        before = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).steps[0].tx[0]?.hash : undefined;
        if (end !== "answered twice") throw new Error("closed");
        call.answers(200, { txHash: hash });
      },
      abort: async () => call.fails(),
    } as never);
    if (end === "write failed") rmSync(temp, { recursive: true });
  });
  if (end === "answered twice") await pay;
  else await assert.rejects(pay);
  if (end === "write failed") assert.match(stop, /reconcile/i);
  else assert.equal(before, hash);
  await evidence.close(() => {});
  assert.deepEqual(await allSent(a, 10), [hash]);
  assert.equal(a.relay.length, 1);
  const step = JSON.parse(readFileSync(file, "utf8")).steps[0];
  assert.deepEqual(step.tx, [{ hash, by: "the relay, for A", fee: null }]);
  assert.equal(step.unresolved, undefined);
});

describe("who reaches a window's wallet", () => {
  for (const id of ["20o", "20l", "20s"]) it("allows only the second transfer tab during its step for UC-" + id, async () => {
    const { localOrigin, localWallet } = await import("./relay-fixture.mts");
    const { AMOY, SEPOLIA } = await import("./places.mts");
    const { isolateRelay, envelope } = await import("./polygon-relay.mts");
    const { generatePrivateKey } = await import("viem/accounts");
    const { encodeFunctionData, erc721Abi } = await import("viem");
    const frame = () => ({ url: () => localOrigin + "/shop" });
    const tab = () => {
      const main = frame();
      return { mainFrame: () => main, url: () => main.url(), on() {}, async evaluate() {} };
    };
    const first = tab(), second = tab(), third = tab();
    let pages = 0;
    type Tab = ReturnType<typeof tab>;
    type Call = (source: { page: Tab; frame: ReturnType<typeof frame> }, req: { method: string; params?: unknown[] }) =>
      Promise<{ result?: unknown; error?: { code: number } }>;
    let binding!: Call, post!: (route: unknown) => Promise<void>;
    const context = {
      setDefaultNavigationTimeout() {}, addInitScript: async () => {}, newPage: async () => ++pages === 1 ? first : second,
      exposeBinding: async (name: string, handler: Call) => { if (name === "__e2eWallet") binding = handler; },
      route: async (_: unknown, handler: typeof post) => { post = handler; },
    };
    const actor = await openActor({ newContext: async () => context } as unknown as Browser, {
      name: "A", key: generatePrivateKey(), allowedTo: [], sites: localOrigin, holds: true, originalPageOnly: true,
      transferCase: "UC-" + id, chainId: SEPOLIA.chain.id,
    });
    const { wallet } = actor;
    localWallet(wallet);
    const from = wallet.address;
    const state = await isolateRelay(Object.assign(actor, { address: from }) as import("./scenarios.mts").Person, localOrigin, id);
    const read = (page: Tab, source = page.mainFrame()) => binding({ page, frame: source }, { method: "eth_chainId" });
    const call = encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [from, AMOY.mana, 1n] });
    const typed = JSON.stringify({ domain: { name: "Transfer", chainId: AMOY.chain.id, verifyingContract: AMOY.marketplace },
      types: { MetaTransaction: [{ name: "nonce", type: "uint256" }, { name: "functionSignature", type: "bytes" }] },
      primaryType: "MetaTransaction", message: { nonce: "8", functionSignature: call } });
    const submit = async (page: Tab) => {
      const answer = await binding({ page, frame: page.mainFrame() }, { method: "eth_signTypedData_v4", params: [from, typed] });
      assert.equal(answer.error, undefined);
      const data = envelope(from, call, answer.result as import("viem").Hex, true);
      await post({
        request: () => ({ frame: page.mainFrame, method: () => "POST", url: () => localOrigin + "/transactions-api/v1/transactions",
          postDataJSON: () => ({ transactionData: { from, params: [AMOY.marketplace, data] } }) }),
        abort: async () => {}, fulfill: async () => {},
      });
    };
    const inTab = async (run: () => Promise<void>) => actor.inTransferTab!(async page => {
      assert.ok(page === (second as unknown));
      assert.ok((await read(second)).result);
      await run();
    });
    assert.ok((await read(first)).result);
    if (id !== "20o") await inTab(async () => {});
    const original = submit(first);
    if (id !== "20l") await original;
    else {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(state.posts, 1);
    }
    await inTab(async () => {
      if (id === "20o") await submit(second);
      assert.equal(actor.cut.length, 0);
      assert.equal((await read(third)).error?.code, 4100);
      assert.equal((await read(second, frame())).error?.code, 4100);
      second.mainFrame().url = () => SITE;
      assert.equal((await read(second)).error?.code, 4100);
    });
    state.release();
    await original;
    second.mainFrame().url = () => localOrigin;
    assert.equal((await read(second)).error?.code, 4100);
    assert.equal(actor.cut.length, 4);
    assert.equal(pages, 2);
    assert.equal(state.posts, id === "20o" ? 2 : 1);
    assert.equal(state.finished, state.posts);
    assert.deepEqual(state.signed.map(r => r.nonce), id === "20o" ? [8n, 8n] : [8n]);
  });

  for (const holds of [false, true]) describe(holds ? "in-world dry run" : "paid in-world run", () => {
    const app = SITE + "/play/app.html";
    it("lets the game read the connected accounts without connecting the wallet", async () => {
      const { actor, page, main, toWallet } = await opened(holds, { inWorld: true });
      const game = { url: () => app, parentFrame: () => main };
      const read = () => toWallet({ page, frame: game }, { method: "eth_accounts" });
      assert.deepEqual(await read(), { result: [] });
      const connected = await toWallet({ page, frame: main }, { method: "eth_requestAccounts" });
      assert.deepEqual(connected, { result: [actor.wallet.address] });
      game.url = () => app + "?session=test#start";
      assert.deepEqual(await read(), connected);
      assert.deepEqual(actor.cut, []);
    });

    it("stops every other game request and account reads from other sources", async () => {
      const { actor, page, main, toWallet } = await opened(holds, { inWorld: true });
      const game = { url: () => app, parentFrame: () => main };
      const refuse = async (method: string, frame: Parameters<typeof toWallet>[0]["frame"] = game, tab = page) => {
        const before = actor.cut.length;
        assert.deepEqual(await toWallet({ page: tab, frame }, { method }), { error: { code: 4100, message: "Unexpected wallet source" } });
        assert.equal(actor.cut.length, before + 1);
      };
      for (const method of ["eth_requestAccounts", "eth_chainId", "eth_signTypedData_v4", "eth_sendTransaction"]) await refuse(method);
      await refuse("eth_accounts", { ...game, parentFrame: () => game });
      await refuse("eth_accounts", { ...game, url: () => app + "/extra" });
      await refuse("eth_accounts", { ...game, url: () => "https://other.example.com/play/app.html" });
      const other = { ...main, parentFrame: () => null };
      const tab = { ...page, mainFrame: () => other };
      await refuse("eth_accounts", { ...game, parentFrame: () => other }, tab);
      await refuse("eth_accounts", other, tab);
      main.url = () => "https://other.example.com/play";
      await refuse("eth_accounts");
      assert.deepEqual(actor.wallet.wanted, []);
    });
  });

  it("keeps the game read out of both stricter page modes", async () => {
    for (const mode of [{ singlePage: true }, { originalPageOnly: true }]) {
      const { actor, page, main, toWallet } = await opened(true, { inWorld: true, ...mode });
      const frame = { url: () => SITE + "/play/app.html", parentFrame: () => main };
      await toWallet({ page, frame }, { method: "eth_accounts" });
      assert.equal(actor.cut.length, 1);
    }
  });

  it("restricts an isolated purchase to the original page, its main frame and the site's own origin", async () => {
    const { toWallet, page, main, from, actor } = await opened(true, { singlePage: true });
    const frame = Object.assign(main, { url: (): string => SITE });
    const ask = () => toWallet({ page, frame }, { method: "eth_chainId" });
    assert.match(JSON.stringify(await ask()), /0x13882/);
    await from(SITE);
    await toWallet({ page, frame: { url: () => SITE } }, { method: "eth_chainId" });
    frame.url = () => "https://other.example.test";
    await ask();
    assert.equal(actor.cut.length, 3);
  });
  it("is the site's own page, and no frame or other site", async () => {
    const { from } = await opened(true);
    const refused = async (...who: Parameters<typeof from>) => JSON.stringify(await from(...who));
    assert.match(await refused(`${SITE}/shop`), /0x13882/);
    assert.match(await refused(`${SITE}/preview`, false), /a frame of https:\/\/testnet\.example\.com is not the Shop's page/);
    assert.match(await refused("https://other.example.com/shop"), /https:\/\/other\.example\.com is not the Shop's page/);
    assert.match(await refused("about:blank"), /is not the Shop's page/);
  });
});

describe("a private browser window", () => {
  it("allows the engine worker only in the world and never records video or a trace", async () => {
    for (const inWorld of [true, false]) {
      const context = {
        setDefaultNavigationTimeout() {}, exposeBinding() {}, route() {}, newPage: async () => ({ on() {} }), addInitScript: async () => ({}),
      };
      const browser = { newContext: async (o: { serviceWorkers?: string; recordVideo?: unknown }) => {
        assert.equal(o.serviceWorkers, inWorld ? undefined : "block");
        assert.equal(o.recordVideo, undefined);
        return context;
      } } as unknown as Browser;
      const actor = await openActor(browser, { name: "A", key: KEY, allowedTo: [], sites: SITE, privateWindow: true, inWorld, videoDir: "unused", holds: true });
      const { untraced } = await import("./evidence.mts");
      assert.ok(untraced.has(actor.page));
    }
  });
});

describe("a window whose browser loses its wallet", () => {
  it("has none in the pages that it opens next", async () => {
    const [added, removed] = [[] as string[], [] as string[]];
    const context = {
      setDefaultNavigationTimeout: () => {}, exposeBinding: async () => {}, route: async () => {}, newPage: async () => ({ on: () => {} }),
      addInitScript: async (script: string) => (added.push(script), { dispose: async () => void removed.push(script) }),
    };
    const actor = await openActor({ newContext: async () => context } as unknown as Browser, { name: "A", key: KEY, allowedTo: [], sites: SITE, initScript: "covers", holds: true });
    assert.deepEqual([added, removed], [[PAGE_PROVIDER, "covers"], []]);
    await actor.losesWallet!();
    assert.deepEqual(removed, [PAGE_PROVIDER]);
  });
});

describe("a window of an account that signs in by email", () => {
  const account = { address: `0x${"ab".repeat(20)}` as const, storage: { cookies: [], origins: [] } };
  const mail = { address: "tests+buyer@example.com", watch: () => Promise.reject(new Error("not here")) };
  async function byEmail(o: { account?: typeof account; signedIn?: boolean; emailGuard?: EmailGuard }) {
    const got = { binding: 0, scripts: 0, routes: [] as ((url: URL) => boolean)[], context: {} as { storageState?: unknown } };
    const page = { on: () => {}, evaluate: async () => {} };
    const context = { setDefaultNavigationTimeout: () => {}, routeWebSocket: async () => {}, exposeBinding: async () => void got.binding++, addInitScript: async () => void got.scripts++, newPage: async () => page, route: async (matches: (url: URL) => boolean) => void got.routes.push(matches) };
    const browser = { newContext: async (options: object) => ((got.context = options), context) } as unknown as Browser;
    return { got, actor: await openActor(browser, { name: "A", mail, allowedTo: [], sites: SITE, holds: true, ...o }) };
  }
  it("has no wallet for the page to find, answers for the site's signer, and leaves no trace", async () => {
    const { got, actor } = await byEmail({ account, signedIn: true });
    assert.equal(actor.losesWallet, undefined);
    assert.deepEqual([got.binding, got.scripts, actor.mail, actor.wallet.address, untraced.has(actor.page)], [0, 0, mail, account.address, true]);
    assert.equal(got.routes.some((matches) => matches(new URL("/internal/thirdweb-sign", SITE))), true);
    assert.equal(got.context.storageState, account.storage);
  });
  it("distinguishes an unwatched login from a watched login before the first request", async () => {
    assert.equal((await byEmail({ account })).actor.loginStatus!(), undefined);
    const diagnostics: NonNullable<EmailGuard["diagnostics"]> = emailDiagnostics();
    const { actor } = await byEmail({ account, emailGuard: {
      caseId: "login", diagnostics, rpc: "", budget: 0n, nonce: 0, pending: async () => 0,
    } });
    assert.equal(actor.loginStatus!(), 0);
    diagnostics.loginStatus = 429;
    assert.equal(actor.loginStatus!(), 429);
    diagnostics.loginStatus = 0;
    assert.equal(actor.loginStatus!(), 0);
  });
  it("starts signed out when its step is to sign in, as the account that it has to be", async () => {
    const { got, actor } = await byEmail({ account });
    assert.deepEqual([got.context.storageState, actor.wallet.address], [undefined, account.address]);
  });
});

describe("a window of a run that may send nothing", () => {
  it("cuts off what its page sends to the relay or signs for the Shop, and says so", async () => {
    const { actor, ask } = await opened(true);
    assert.equal(actor.wallet.holds, true);
    assert.equal(leaked([actor]), null);
    assert.deepEqual([ask("POST", "/transactions"), ask("POST", "/shop-api/v1/trades"), ask("GET", "/shop-api/v1/trades"), ask("POST", "/shop-api/v1/purchase-offers")], ["cut off", "cut off", "sent", "sent"]);
    assert.equal(leaked([actor]), "A's page tried to send to /transactions; A's page tried to send to /shop-api/v1/trades");
  });
  it("cuts off a rental, a discount and the Credits a purchase would take too", async () => {
    const { ask } = await opened(true);
    for (const path of ["/shop-api/v1/rentals-listings", "/shop-api/v1/coupons", "/shop-api/v1/credit-authorizations", "/shop-api/v1/credit-authorizations/batch", "/shop-api/v1/credit-authorizations/publication", "/credits/credits/authorize", "/credits/credits/authorize-publication", "/shop-api/v1/pack-orders"]) assert.equal(ask("POST", path), "cut off", path);
  });
  it("tells of a call signed for the relay's stand-in that went somewhere else", async () => {
    const { actor } = await opened(true);
    const [first, second] = [`0x${"ab".repeat(65)}`, `0x${"cd".repeat(65)}`] as const;
    // Asked for twice and sent twice, it is one call.
    actor.wallet.standIn = { signed: [first, first], got: [`0x00${"AB".repeat(64)}1b`, `0x00${"ab".repeat(65)}`] };
    assert.equal(leaked([actor]), null);
    actor.wallet.standIn.signed.push(second);
    assert.equal(leaked([actor]), "A's wallet signed a call that the relay's stand-in never got");
  });
  it("tells what its wallet agreed to all the same", async () => {
    const { actor } = await opened(true);
    actor.wallet.bound.push({ what: "to buy a new item" });
    assert.equal(leaked([actor]), "A's wallet agreed to buy a new item");
  });
  it("is told from one that sends for real", async () => {
    const { actor, ask } = await opened(false);
    assert.deepEqual([actor.wallet.holds, ask("POST", "/transactions")], [false, "sent"]);
  });
});

describe("what a window sent", () => {
  const [mine, theirs, late] = ["1", "2", "3"].map((n) => `0x${n.repeat(64)}` as const) as [`0x${string}`, `0x${string}`, `0x${string}`];
  it("holds what its wallet and the relay sent, and nothing for a call that the relay says it never sent", async () => {
    const { actor, relays } = await opened(false);
    actor.wallet.sent.push(mine);
    relays().answers(200, { ok: true, txHash: theirs });
    relays().answers(503, { ok: false, code: "expectation_failed", not_sent: true });
    relays().answers(429, { ok: false, code: "rate_limited" });
    relays("/shop-api/v1/trades").answers(200, { ok: true });
    relays("/transactions", "GET").answers(200, {});
    assert.deepEqual(await allSent(actor, 1000), [mine, theirs, null]);
    assert.deepEqual(actor.relay, [{ status: 200, hash: theirs }, { status: 503, hash: null, code: "expectation_failed", notSent: true }, { status: 429, hash: null, code: "rate_limited" }]);
  });
  it("waits for an answer on its way", async () => {
    const { actor, relays } = await opened(false);
    const call = relays();
    let signed!: () => void;
    actor.wallet.wanted.push({ asked: { what: "to buy" }, answered: new Promise<void>((done) => (signed = done)) });
    setTimeout(() => (actor.wallet.sent.push(mine), signed(), call.answers(200, { txHash: late })), 20);
    assert.deepEqual(await allSent(actor, 5000), [mine, late]);
  });
  it("doesn't take another 429 for a call that was never read", async () => {
    const { actor, relays } = await opened(false);
    relays().answers(429, { ok: false, code: "quota_reached" });
    assert.deepEqual(await allSent(actor, 1000), [null]);
  });
  it("counts each one that may have gone out and nobody knows", async () => {
    const { actor, relays } = await opened(false);
    relays();
    relays().fails();
    relays().answers(504);
    relays().answers(500, { ok: false, code: "unknown" });
    assert.deepEqual(await allSent(actor, 10), [null, null, null, null]);
    actor.wallet.lost = 1;
    actor.wallet.wanted.push({ asked: { what: "to buy" }, answered: new Promise(() => {}) });
    assert.equal((await allSent(actor, 10)).length, 6);
  });
  it("holds nothing that a stand-in for the relay got", async () => {
    const { actor, relays } = await opened(false);
    actor.wallet.standIn = { signed: [], got: [] };
    relays().fails();
    assert.deepEqual([await allSent(actor, 10), actor.relay], [[], []]);
  });
});

describe("passLogin", () => {
  /** A login page that goes back to the Shop when its wallet is chosen, whether it asked the wallet to sign in or not. */
  const loginPage = (chosen: () => Promise<unknown> = async () => {}) => {
    const there = { first: () => there, isVisible: async () => true, waitFor: async () => {}, click: chosen };
    return { waitForURL: async () => {}, waitForLoadState: async () => {}, waitForTimeout: async () => {}, getByTestId: () => there, getByRole: () => there, locator: () => there, url: () => "https://testnet.example.com/shop" };
  };
  const see = { shot: async () => {}, screen: async () => {} };
  it("lets the wallet sign in from the press that chooses it, and only until the login ends", async () => {
    const { actor } = await opened(true);
    for (const ends of [async () => {}, () => Promise.reject(new Error("the page went away"))]) {
      const seen: (boolean | undefined)[] = [];
      actor.page = { ...loginPage(async () => (seen.push(actor.wallet.signsIn), ends())), waitForURL: async () => void seen.push(actor.wallet.signsIn) } as never;
      await passLogin(actor, see).catch(() => {});
      assert.deepEqual([seen.slice(0, 2), actor.wallet.signsIn], [[undefined, true], undefined]);
    }
  });
  it("takes one automatic login on a returning wallet before the Sign in button, with no second press", async () => {
    const { actor } = await opened(true);
    const wallet = actor.wallet;
    await wallet.request({ method: "eth_requestAccounts" });
    wallet.allows = () => assert.fail("unexpected extra login");
    const login = () => wallet.request({ method: "personal_sign", params: [stringToHex("Decentraland Login\nEphemeral address"), wallet.address] });
    let pressed = 0;
    actor.page = { ...loginPage(async () => { pressed++; }), goto: async () => {
      await login();
      await assert.rejects(login(), WalletRefusal);
    } } as never;
    let navigating = true;
    Object.assign(actor.page, {
      url: () => SITE + (navigating ? "/auth/login" : "/shop"),
      getByRole: () => ({ first() { return this; }, isVisible: async () => false, waitFor: async () => {} }),
      waitForTimeout: async () => { navigating = false; },
    });
    const notes: string[] = [];
    const note = (how: string) => { notes.push(how); };
    await signIn(actor, SITE, 1, { ...see, screen: async () => assert.fail("transient login page") }, true, note);
    assert.deepEqual(notes, ["signed in automatically while the Shop reopened"]);
    assert.equal(pressed, 0);
    assert.equal(wallet.signsIn, undefined);
    await assert.rejects(login(), WalletRefusal);
    actor.page = { ...loginPage(), goto: async () => { throw new Error("gone"); } } as never;
    await assert.rejects(signIn(actor, SITE, 1, see, true, note), /gone/);
    actor.page = { ...loginPage(), goto: async () => { await assert.rejects(login(), WalletRefusal); } } as never;
    await signIn(actor, SITE, 1, see, true);
    const button = { first: () => button, click: async () => { pressed++; }, or: () => button, isVisible: async () => false, waitFor: async () => {} };
    actor.page = { ...loginPage(login), goto: async () => {}, getByRole: () => button } as never;
    await signIn(actor, SITE, 1, see, true, note);
    assert.equal(notes.at(-1), "used the Sign in button");
    assert.equal(pressed, 1);
    assert.equal(wallet.signsIn, undefined);
  });
  it("waits for a login only until it ends, whether one came or not", async () => {
    const { actor } = await opened(true);
    const signs = () => actor.wallet.request({ method: "personal_sign", params: [stringToHex("Decentraland Login\nEphemeral address"), actor.wallet.address] });
    actor.wallet.allows = () => assert.fail("not expected");
    actor.page = loginPage() as never;
    await passLogin(actor, see);
    await assert.rejects(signs(), WalletRefusal);
    actor.page = loginPage(() => Promise.reject(new Error("no button"))) as never;
    await assert.rejects(passLogin(actor, see), /no button/);
    await assert.rejects(signs(), WalletRefusal);
    actor.page = loginPage(signs) as never;
    await passLogin(actor, see);
    assert.deepEqual(actor.wallet.wanted.map((w) => w.why), ["not expected", "not expected", undefined]);
  });
});

describe("the account a wallet is switched to", () => {
  it("may be asked to sign in once, until it is switched back", async () => {
    const { actor } = await opened(false);
    await switchAccount(actor, `0x${"bb".repeat(20)}`);
    assert.equal(actor.wallet.signsIn, true);
    await switchAccount(actor);
    assert.deepEqual([actor.wallet.signsIn, actor.wallet.switchedTo], [undefined, undefined]);
  });
  it("may ask for nothing where no sign-in is expected, not even as it hears of the change", async () => {
    const { actor } = await opened(false);
    let answered: Promise<unknown> | undefined;
    actor.page = { evaluate: async () => void (answered = actor.wallet.request({ method: "eth_requestAccounts" }).catch(() => "refused")) } as never;
    const heard = async (o?: { signsIn: boolean }) => {
      actor.wallet.wanted.length = 0;
      await switchAccount(actor, `0x${"bb".repeat(20)}`, o);
      return [await answered === "refused", actor.wallet.wanted.map((w) => w.asked.what)];
    };
    assert.deepEqual(await heard({ signsIn: false }), [true, ["to connect its other account"]]);
    assert.deepEqual(await heard(), [false, []]);
  });
});

describe("the credits that the site gives a page", () => {
  const answer = { credit: { id: `0x${"AB".repeat(32)}`, amount: "5", expiresAt: 9, signature: "0xCD" }, maxCreditedValue: "7", usdCents: 60 };
  const body = { items: [{ usdPriceCents: 60, contractAddress: "0xAA", itemId: "1" }] };
  it("are told to a wallet that sends, whole, and one that can't be read as such", async () => {
    const { actor, relays } = await opened(false);
    relays("/shop-api/v1/credit-authorizations/batch", "POST", body).answers(200, answer);
    relays("/shop-api/v1/credit-authorizations", "POST", body.items[0]).answers(200, { ok: true });
    relays("/shop-api/v1/credit-authorizations/batch", "POST", body).answers(409, { message: "Price changed" });
    relays("/shop-api/v1/credit-authorizations/cancel", "POST", { salts: [] }).answers(200, { released: 1 });
    assert.deepEqual(await Promise.all(actor.wallet.credits), [{ salt: `0x${"ab".repeat(32)}`, value: 5n, expires: 9n, signature: "0xcd", most: 7n, cents: 60, items: ["0xaa:1"] }, null]);
  });
  it("are of the step that asked for them, whenever the answer comes", async () => {
    const { actor, relays } = await opened(false);
    const [before, late] = [actor.wallet.credits, relays("/shop-api/v1/credit-authorizations/batch", "POST", body)];
    // As the next step begins.
    actor.wallet.credits = [];
    const now = relays("/shop-api/v1/credit-authorizations/batch", "POST", body);
    late.answers(200, answer);
    assert.deepEqual([before.length, actor.wallet.credits.length], [1, 0]);
    now.answers(200, { ...answer, usdCents: 70 });
    assert.deepEqual([before.length, (await Promise.all(actor.wallet.credits)).map((g) => g!.cents)], [1, [70]]);
  });
  it("are told while the relay is a stand-in too", async () => {
    const { actor, relays } = await opened(false);
    actor.wallet.standIn = { signed: [], got: [] };
    relays("/shop-api/v1/credit-authorizations/batch", "POST", body).answers(200, answer);
    assert.equal(actor.wallet.credits.length, 1);
  });
  it("come only from the site itself, to its own page, on the paths that give them", async () => {
    const { actor, relays } = await opened(false);
    const path = "/shop-api/v1/credit-authorizations";
    relays(path, "POST", body, { site: "https://other.example.com" }).answers(200, answer);
    relays(path, "POST", body, { frame: {} }).answers(200, answer);
    for (const near of [`/other${path}`, `${path}/publication`, `${path}/`]) relays(near, "POST", body).answers(200, answer);
    relays(path, "GET").answers(200, answer);
    assert.deepEqual(actor.wallet.credits, []);
    relays(path, "POST", body).answers(200, answer);
    assert.equal(actor.wallet.credits.length, 1);
  });
  it("are left to the stand-in where nothing is sent", async () => {
    const { actor, relays } = await opened(true);
    relays("/shop-api/v1/credit-authorizations/batch", "POST", body).answers(200, answer);
    assert.deepEqual(actor.wallet.credits, []);
  });
});

describe("a wallet that locks", () => {
  it("tells the page that it names no account", async () => {
    const { actor } = await opened(false);
    const told: unknown[] = [];
    actor.page = { evaluate: async (_: unknown, accounts: unknown) => void told.push(accounts) } as never;
    await lockWallet(actor);
    assert.deepEqual([actor.wallet.locked, told], [true, [[]]]);
  });
});

describe("relayFull", () => {
  const relay = (...codes: (string | undefined)[]) => codes.map((code) => ({ status: 400, hash: null, ...(code ? { code } : {}) }));
  it("tells a relay that takes no more calls from one that refuses a call", () => {
    assert.equal(relayFull([{ name: "A", relay: relay(undefined, "expectation_failed") }]), null);
    assert.match(relayFull([{ name: "A", relay: relay("expectation_failed") }, { name: "B", relay: relay("quota_reached") }])!, /no more calls from B/);
    assert.match(relayFull([{ name: "A", relay: relay("relay_budget_spent") }])!, /no more free calls from anybody/);
  });
});

describe("a cancellation in Create or through Manage", () => {
  const hash = toHex(71, { size: 32 });
  const from = privateKeyToAccount(KEY).address;
  const collection = toHex(42, { size: 20 });
  const sig = ("0x" + "00".repeat(64) + "1b") as Hex;
  const to = AMOY.marketplace;
  const listing = { what: "list", contract: to, signature: sig, message: {
    checks: { uses: "10", expiration: "123", effective: "1", salt: hash, contractSignatureIndex: "0", signerSignatureIndex: "0",
      allowedRoot: zeroHash, externalChecks: [] },
    sent: [{ assetType: "4", contractAddress: collection, value: "2", extra: "0x" }],
    received: [{ assetType: "1", contractAddress: AMOY.mana, value: "10", beneficiary: from, extra: "0x" }],
  } };
  const call = cancelCall(from, listing);
  // Create writes the call bytes immediately followed by the length of the signature.
  const word = (n: number) => toHex(n, { size: 32 });
  const data = concatHex(["0xd8ed1acc", padHex(from), word(96), word(128 + (call.length - 2) / 2),
    word((call.length - 2) / 2), call, word(65), padHex(sig, { size: 96, dir: "right" })]);
  async function setup(create = false, fault = "") {
    const { guardRemoval, mayPayRemoval } = await import("./creator.mts");
    const { actor, routes, relays, main } = await opened(false);
    const a = Object.assign(actor, { address: from }) as Person;
    a.wallet.signed.push(listing);
    let forwards = 0, aborts = 0;
    const sends: Hex[] = [];
    a.wallet.sendOwn = async tx => {
      const directHash = toHex(72 + sends.length, { size: 32 });
      sends.push(tx.data!);
      a.wallet.submissions++;
      a.wallet.sent.push(directHash);
      return directHash;
    };
    const blockHash = toHex(99, { size: 32 });
    const details = (id: Hex) => ({ to, from: id === hash ? collection : from, blockNumber: 8n, blockHash });
    const c = { a, b: {}, gas: true, sites: SITE, chain: {
      chain: { id: 80002 }, getChainId: async () => 80002,
      waitForTransactionReceipt: async (q: { hash: Hex }) => {
        if (fault === "missing receipt") throw new Error("pending");
        return { ...details(q.hash), status: fault === "reverted" ? "reverted" : "success",
          transactionHash: fault === "wrong receipt" ? blockHash : q.hash };
      },
      getTransaction: async (q: { hash: Hex }) => ({
        ...details(q.hash), hash: fault === "wrong hash" ? blockHash : q.hash, value: 0n,
        blockNumber: fault === "wrong block" ? 9n : 8n, chainId: fault === "wrong chain" ? 1 : 80002,
        to: fault === "wrong marketplace" ? collection : to,
        input: q.hash !== hash ? sends[Number(BigInt(q.hash)) - 72] :
          fault === "unrelated" ? "0x1234" : fault === "no envelope" ? call :
          fault === "wrong envelope" ? data.slice(0, -64) + "1c" + data.slice(-62) : data,
      }),
    } } as unknown as Context;
    const url = SITE + "/create/collections/fixture";
    const before = routes.length;
    if (!create) {
      const gate = await guardRemoval(c, url);
      gate.bind({ mainFrame: () => main, url: () => url } as never);
    }
    const sign = () => a.wallet.signedMeta!(to, call, sig, 0n, false);
    const post = async (status: number, reply: object, body: unknown = { transactionData: { from, params: [to, data] } }) => {
      const event = create ? relays("/transactions-api/v1/transactions", "POST", body as object) : undefined;
      if (routes.length === before) {
        event?.fails();
        return;
      }
      const req = Object.assign(event?.request ?? { frame: () => main, method: () => "POST",
        url: () => SITE + "/transactions-api/v1/transactions", postDataJSON: () => body },
        { redirectedFrom: () => null, postData: () => JSON.stringify(body) });
      await routes.at(-1)!.handler({
        request: () => req,
        fetch: async (opts: { postData: string; maxRetries: number; maxRedirects: number; timeout: number }) => {
          assert.deepEqual(opts, { postData: JSON.stringify(body), maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS });
          forwards++;
          if (!status) throw new Error("lost");
          return { status: () => status, json: async () => reply };
        },
        fulfill: async () => { event?.answers(status, reply); },
        abort: async () => { aborts++; event?.fails(); },
      } as never);
    };
    return { a, c, url, sends, sign, post, counts: () => [forwards, sends.length, aborts], mayPay: () => mayPayRemoval(a),
      cleanup: () => cancelLeftOpen(c, a) };
  }
  for (const id of ["UC-23a", "UC-23b"]) {
    const failures = id === "UC-23a" ? ["unrelated", "wrong receipt", "wrong hash", "wrong block", "wrong chain",
      "wrong marketplace", "no envelope", "wrong envelope", "reverted", "missing receipt"] : [];
    for (const mode of ["lost", "named in a 504", "stale", "refused", "fallback", "confirmed", ...failures]) {
      it(id + " checks the original listing and the relay reply through cleanup when " + mode, async t => {
        const { CASES } = await import("./cases.mts");
        const { OFF_SALE } = await import("./creator.mts");
        const f = await setup(true, mode);
        const steps = CASES.find(s => s.id === id)!.steps(f.c);
        t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
          { name: OFF_SALE, contractAddress: collection, itemId: "2", available: 10 },
        ] }));
        await steps[1]!.run({} as never);
        const action = steps.find(step => step.part === "when")!;
        const by = { from, chain: 80002 };
        const asks = action.asks!;
        assert.ok(asks !== "any" && typeof asks[0] === "function" && asks[1] && typeof asks[1] !== "function");
        const sign = asks[0], fallback = asks[1].maybe;
        const request = (functionData: Hex) => askedToSign({ domain: { verifyingContract: to }, primaryType: "MetaTransaction",
          message: { functionData }, types: {} }, by);
        const replacement = { ...listing, signature: ("0x" + "11".repeat(64) + "1c") as Hex };
        const other = cancelCall(from, replacement);
        const replace = () => f.a.wallet.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify({
          domain: { verifyingContract: to, name: AMOY.signsAs, version: "1.0.0", salt: toHex(80002, { size: 32 }) },
          types: TYPES, primaryType: "Trade", message: { ...listing.message,
            checks: { ...listing.message.checks, expiration: "4102444800" },
            received: [{ ...listing.message.received[0], assetType: "2", value: "300000000000000000" }] },
        })] });
        const submit = id === "UC-23a" ? "update-price-submit" : "remove-listing-confirm";
        const element = (name: string) => ({
          getByTestId: element, filter() { return this; }, getByText() { return this; },
          or() { return this; }, first() { return this; }, isVisible: async () => name !== "sale-error-modal",
          waitFor: async () => {}, scrollIntoViewIfNeeded: async () => {}, fill: async () => {},
          click: async () => {
            if (!name.includes(submit)) return;
            sign(request(call));
            f.sign();
            if (mode === "stale") {
              const stale = data.replace(sig.slice(2), replacement.signature.slice(2));
              await f.post(200, { txHash: hash }, { transactionData: { from, params: [to, stale] } });
            } else if (mode === "refused" || mode === "fallback") {
              await f.post(503, { ok: false, not_sent: true });
              if (mode === "fallback") {
                assert.throws(() => fallback(askedToSend({ to, data: other }, by)), /signed in this run/);
                fallback(askedToSend({ to, data: call }, by));
                await f.a.wallet.sendOwn({ to, data: call }, 80002);
              }
            } else if (mode === "lost") await f.post(0, {});
            else if (mode === "named in a 504") await f.post(504, { ok: false, message: "transaction " + hash + " may have been sent" });
            else await f.post(200, { ok: true, txHash: hash });
            if (id === "UC-23a" && !["lost", "refused", "stale", "named in a 504"].includes(mode)) {
              assert.ok(typeof asks[2] === "function");
              f.a.wallet.allows = asks[2];
              await replace();
            }
          },
        });
        Object.assign(f.a.page, { url: () => f.url, goto: async () => {}, getByTestId: element, locator: element });
        const attempt = action.run({ shot: async () => {} } as never);
        const accepted = ["confirmed", "fallback"].includes(mode);
        if (accepted) await attempt;
        else if (failures.includes(mode)) {
          await assert.rejects(attempt);
          assert.match(f.a.wallet.wanted.at(-1)?.why ?? "", /reconcile/i);
        } else await assert.rejects(attempt, /removal request/);
        assert.equal(f.counts()[0], Number(mode !== "stale"));
        assert.equal(f.a.relayed.length, 1);
        if (mode === "stale") assert.ok(f.a.cut.length);
        const changed = accepted && id === "UC-23a";
        assert.equal(f.a.wallet.signed.length, changed ? 2 : 1);
        if (!changed) assert.throws(() => sign(request(other)), /signed in this run/);
        if (changed) {
          await assert.rejects(replace());
          assert.equal(f.a.wallet.signed.length, 2);
        }
        const result = await f.cleanup();
        if (mode === "lost" || failures.includes(mode)) assert.match(result.left.join(" "), /Reconcile/);
        if (["confirmed", "fallback", "named in a 504"].includes(mode)) assert.deepEqual(result.left, []);
        const expected = mode === "refused" || mode === "fallback" ? [call] : [];
        if (changed) expected.push(cancelCall(from, f.a.wallet.signed[1]!));
        assert.deepEqual(f.sends, expected);
        await f.cleanup();
        assert.deepEqual(f.sends, expected);
        assert.throws(() => fallback(askedToSend({ to, data: call }, by)));
      });
    }
  }
  for (const [name, status, reply] of [
    ["bare throttle", 429, { ok: false, code: "rate_limited" }],
    ["success without hash", 200, { not_sent: true }],
    ["contradiction", 503, { ok: true, not_sent: true }],
    ["pending", 409, { ok: false, code: "relay_in_flight", not_sent: true }],
    ["lost", 0, {}],
    ["hash", 200, { ok: true, txHash: hash }],
    ["refusal with hash", 500, { not_sent: true, txHash: hash }],
    ["sent", 500, { not_sent: true, message: "transaction sent" }],
    ["success code", 500, { not_sent: true, code: "success" }],
    ["message with hash", 500, { not_sent: true, message: "transaction " + hash }],
    ["a refusal without its ok field", 503, { code: "high_congestion", not_sent: true }],
    ["unknown fate", 409, { ok: false, code: "relay_unknown", not_sent: true }],
    ["an extra field", 503, { ok: false, not_sent: true, transactionId: "queued" }],
    ["refusal", 503, { ok: false, code: "high_congestion", not_sent: true }],
    ["refusal over a nonce", 409, { ok: false, code: "nonce_mismatch", not_sent: true, expectedNonce: "2", signedNonce: "1",
      message: "The meta-transaction was signed with nonce 1. If another transaction is in flight, wait for it to finish." }],
    ["refusal while paused", 503, { ok: false, code: "relayer_disabled", not_sent: true, error: "relayer_disabled",
      message: "Sales are not broadcast while paused." }],
  ] as const) {
    it("carries " + name + " through the response listener, wallet gate and cleanup", async () => {
      const f = await setup();
      f.sign();
      await f.post(status, reply);
      const refused = name === "refusal" || name.startsWith("refusal over") || name.startsWith("refusal while");
      assert.equal(f.mayPay(), refused);
      const cleanup = await f.cleanup();
      if (name === "hash" || name === "refusal with hash") assert.deepEqual(cleanup, { cancelled: 0, left: [] });
      else if (!refused) assert.match(cleanup.left.join(" "), /Reconcile/);
      await f.cleanup();
      assert.equal(f.counts()[0], 1);
      assert.equal(f.counts()[1], Number(refused));
    });
  }
  it("never retries a direct submission even if the RPC refused it and its hash was retracted", async () => {
    const f = await setup();
    f.sign();
    await f.post(503, { ok: false, not_sent: true });
    assert.ok(f.mayPay());
    f.a.wallet.submissions++;
    assert.ok(!f.mayPay());
    assert.match((await f.cleanup()).left.join(" "), /Reconcile/);
    assert.equal(f.counts()[1], 0);
  });
  it("never pays again after a direct fallback", async () => {
    const f = await setup();
    f.sign();
    await f.post(503, { ok: false, not_sent: true });
    assert.ok(f.mayPay());
    await f.a.wallet.sendOwn({ to, data: call }, 80002);
    await f.cleanup();
    assert.equal(f.counts()[1], 1);
  });
  for (const mode of ["early", "sender", "destination", "call", "signature", "extra", "again"]) {
    it("stops a removal request with " + mode + " before forwarding", async () => {
      const f = await setup();
      if (mode !== "early") f.sign();
      if (mode === "again") await f.post(200, { txHash: hash });
      const stale = mode === "signature" ? data.slice(0, -64) + "1c" + data.slice(-62) :
        mode === "call" ? data.replace(call.slice(2), "00000000" + call.slice(10)) : data;
      await f.post(200, { txHash: hash }, { transactionData: { from: mode === "sender" ? collection : from,
        params: [mode === "destination" ? collection : to, stale] }, ...(mode === "extra" ? { other: true } : {}) });
      assert.deepEqual(f.counts(), [Number(mode === "again"), 0, 1]);
      assert.ok(f.a.cut.length);
      assert.ok(!f.mayPay());
    });
  }
});

describe("restoring the first sale permission", () => {
  for (const mode of ["already on", "unreadable", "wrong collection", "no signature", "unmatched post", "lost", "pending", "wrong call", "confirmed"]) {
    it("restores only a confirmed enable from this run when " + mode, async t => {
      const { CASES } = await import("./cases.mts");
      const { KEPT, NEVER } = await import("./creator.mts");
      const { envelope } = await import("./polygon-relay.mts");
      const { actor, relays } = await opened(false);
      const from = toHex(31, { size: 20 }), address = toHex(32, { size: 20 });
      const sig = ("0x" + "12".repeat(64) + "1b") as Hex;
      const hash = toHex(33, { size: 32 }), blockHash = toHex(34, { size: 32 });
      const set = (on: boolean) => encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[AMOY.marketplace], [on]] });
      const a = Object.assign(actor, { address: from }) as Person;
      t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
        { name: NEVER, contractAddress: address, itemId: "0", available: 2 },
      ] }));
      let on = mode === "already on", sends = 0, reads = 0;
      const chain = {
        chain: { id: 80002 },
        readContract: async (q: { functionName: string; address: string }) => {
          assert.equal(q.address, address);
          if (q.functionName === "creator") return from;
          if (q.functionName === "name") return mode === "wrong collection" ? "Other" : KEPT;
          if (++reads === 1 && mode === "unreadable") throw new Error("offline");
          return on;
        },
        waitForTransactionReceipt: async () => {
          if (mode === "pending") throw new Error("still pending");
          return { transactionHash: hash, status: "success", blockNumber: 8n, blockHash, to: address };
        },
        getBlockNumber: async () => 9n,
        getTransaction: async () => ({ hash, to: address, blockNumber: 8n, blockHash, chainId: 80002,
          value: 0n, input: envelope(from, set(mode !== "wrong call"), sig, true) }),
      };
      a.wallet.sendOwn = async (tx, id) => {
        assert.equal(id, 80002);
        assert.equal(tx.to, address);
        assert.equal(tx.data, set(false));
        sends++;
        on = false;
        return hash;
      };
      const steps = CASES.find(s => s.id === "UC-22a")!.steps({ a, gas: true, sites: SITE, chain } as unknown as Context);
      await steps[0]!.run({} as never);
      const check = () => steps[1]!.run({} as never);
      const restore = () => steps.find(s => s.always)!.run({} as never);
      if (["already on", "unreadable", "wrong collection"].includes(mode)) {
        await assert.rejects(check());
        on = true;
        await restore();
      } else {
        await check();
        if (mode !== "no signature") {
          if (mode !== "unmatched post") a.wallet.signedMeta?.(address, set(true), sig, 0n, true);
          const relay = relays();
          if (mode === "lost") relay.fails();
          else relay.answers(200, { ok: true, txHash: hash });
          await new Promise(resolve => setImmediate(resolve));
        }
        on = mode !== "pending" && mode !== "lost";
        if (["unmatched post", "lost", "pending", "wrong call"].includes(mode)) await assert.rejects(restore(), /reconcile/i);
        else {
          await restore();
          await restore();
        }
      }
      assert.equal(sends, Number(mode === "confirmed"));
    });
  }
});
