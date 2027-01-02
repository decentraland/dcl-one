import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { capGas, MAX_GWEI } from "./fees.mts";
import { CALLS } from "./asked.mts";
import { SEPOLIA_LAND, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { Waiting } from "./evidence.mts";
import { removals, nameReview, wearableForSale, previewFigures, takeDay, emailRentalPhase, netOfOne, onePurchase } from "./email-cases.mts";
import { checkMainnets, compareHoldings } from "./email-funds.mts";
import { TransactionReceiptNotFoundError, keccak256, encodeFunctionData, erc20Abi, parseEther, parseGwei, toHex, type Hex } from "viem";
import { SEPOLIA, AMOY } from "./places.mts";
import { handsRecord, letsSpendMana } from "./stops.mts";
import { testnetWallet } from "./wallet.mts";
import { emailDiagnostics, protectEmail, checkedTransaction, requestKind, checkedAccount, noRedirect, guardEmail } from "./email-gate.mts";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { paymentGas, payableEmail } from "./email-budget.mts";
import { saleButton } from "./creator.mts";
import { zeroFeeBalance } from "./land.mts";

const from = AMOY.mana;
const approve = (spender = SEPOLIA.marketplace, value = "1") => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, parseEther(value)] });
const tx = { type: 2, chainId: toHex(SEPOLIA.chain.id), nonce: "0x3", to: SEPOLIA.mana, data: approve(), value: "0x0", gas: "0x10000", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1" };
const allowed = letsSpendMana(SEPOLIA.marketplace, "1", "1", SEPOLIA);
const budget = parseEther("0.01");
const route = (path: string, method: string, body?: unknown) => requestKind(new URL(path, "https://shop.example"), "https://shop.example", method, body);
const service = "https://embedded-wallet.thirdweb.com/api/";

describe("closing the email window", () => {
  const origin = "https://shop.example";
  const urls = {
    page: origin + "/shop/overview", public: origin + "/shop-api/v3/catalog/items",
    preflight: origin + "/rpc/sepolia", read: origin + "/shop-api/v1/profiles/faces",
    account: service + "2024-05-05/accounts", sign: service + "v1/enclave-wallet/sign-transaction",
  };
  type Kind = keyof typeof urls;
  const reads = ["page", "public", "preflight", "read"] as const;
  async function windowFor(dry: boolean) {
    const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: from, allowedTo: [SEPOLIA.mana], holds: dry });
    wallet.allows = allowed;
    const frame = {};
    let gone = false;
    const page = { mainFrame: () => frame, url: () => urls.page, isClosed: () => gone };
    let handle!: (route: unknown) => Promise<void>;
    const context = { route: async (_: string, handler: typeof handle) => { handle = handler; } };
    const cut: string[] = [], fetched: Kind[] = [], aborted: Kind[] = [], delivered: Kind[] = [];
    const finish = await protectEmail(context as never, page as never, origin, wallet, cut, {
      nonce: 3, pending: async () => 3, budget, rpc: origin, caseId: "UC-43h", dry,
      chain: { request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", "0x1"] } : "0x1" } as never, mainnets: async () => {},
    });
    let failDelivery = false;
    const visit = (kind: Kind, status: () => Promise<number> = async () => 200) => handle({
      request: () => ({
        url: () => urls[kind], frame: () => frame, resourceType: () => kind === "page" ? "document" : "fetch",
        method: () => kind === "preflight" ? "OPTIONS" : kind === "read" || kind === "sign" ? "POST" : "GET",
        isNavigationRequest: () => kind === "page",
        allHeaders: async () => ({ authorization: "Bearer embedded-wallet-token:example", "x-client-id": "example" }),
        postData: () => JSON.stringify(kind === "read" ? { ids: [from] } : { transactionPayload: tx }),
      }),
      fetch: async (options: { maxRedirects: number; maxRetries: number }) => {
        fetched.push(kind);
        if (options.maxRedirects !== 0 || options.maxRetries !== 0) return { status: () => 307 };
        const code = await status();
        return { status: () => code, ok: () => code === 200, json: async () => ({ wallets: [{ type: "enclave", address: from }] }) };
      },
      abort: async () => { aborted.push(kind); if (gone) throw new Error("window closed"); },
      fulfill: async () => { if (gone || failDelivery) throw new Error("window closed"); delivered.push(kind); },
    });
    return { cut, fetched, aborted, delivered, visit, finish, breakDelivery: () => { failDelivery = true; }, close: () => { gone = true; finish.closing(); return finish(); } };
  }

  function inFlight() {
    let release!: (status: number) => void, fail!: (e: Error) => void;
    const reply = new Promise<number>((resolve, reject) => { release = resolve; fail = reject; });
    return { wait: () => reply, release, fail };
  }
  const dispatched = () => new Promise(resolve => setImmediate(resolve));

  it("drains permitted reads even when fetch, fulfill or abort loses the window", async () => {
    for (const dry of [true, false]) {
      const h = await windowFor(dry);
      const pending = inFlight();
      const work = reads.map(k => h.visit(k, pending.wait));
      const late = inFlight();
      work.push(h.visit("public", late.wait));
      await dispatched();
      assert.deepEqual(h.fetched, [...reads, "public"]);
      const closing = h.close();
      pending.fail(new Error("context closed"));
      late.release(200);
      await Promise.all([...work, closing]);
      assert.deepEqual(h.cut, []);
      assert.deepEqual(h.delivered, []);
    }
  });

  it("aborts a failed read without stopping the next one", async () => {
    for (const dry of [true, false]) {
      const h = await windowFor(dry);
      for (const k of reads.slice(1)) {
        await h.visit(k, async () => { throw new Error(k === "read" ? "timeout" : "connection reset"); });
        await h.visit(k);
      }
      assert.deepEqual(h.aborted, reads.slice(1));
      assert.deepEqual(h.delivered, reads.slice(1));
      assert.deepEqual(h.cut, []);
      await h.finish();
    }
  });

  it("cuts on a later navigation that fails in transport, status or delivery", async () => {
    for (const dry of [true, false]) for (const fault of ["network", "status", "fulfill"]) {
      const h = await windowFor(dry);
      await h.visit("page");
      if (fault === "fulfill") h.breakDelivery();
      await h.visit("page", async () => {
        if (fault === "network") throw new Error("timeout");
        return fault === "status" ? 500 : 200;
      });
      assert.deepEqual(h.cut, ["email-denied-page"]);
      await h.visit("account");
      assert.deepEqual(h.fetched, ["page", "page"]);
      await assert.rejects(h.finish());
    }
  });

  it("still cuts on redirected reads while closing", async () => {
    for (const dry of [true, false]) for (const k of reads) {
      const h = await windowFor(dry);
      const pending = inFlight();
      const work = h.visit(k, pending.wait);
      await dispatched();
      const closing = assert.rejects(h.close(), /email-policy-violation/);
      pending.release(307);
      await Promise.all([closing, work]);
      assert.deepEqual(h.cut, ["email-denied-" + k]);
    }
  });

  it("still cuts if the signer loses the window in flight", async () => {
    const h = await windowFor(false);
    await h.visit("account");
    const pending = inFlight();
    const work = h.visit("sign", pending.wait);
    await dispatched();
    assert.deepEqual(h.fetched, ["account", "sign"]);
    const closing = assert.rejects(h.close(), /email-unresolved-signature|email-policy-violation/);
    pending.fail(new Error("context closed"));
    await Promise.all([closing, work]);
    assert.deepEqual(h.cut, ["email-denied-sign"]);
    assert.deepEqual(h.delivered, ["account"]);
  });

  it("does not discard a failed account response at close", async () => {
    const h = await windowFor(true);
    const pending = inFlight();
    const work = h.visit("account", pending.wait);
    await dispatched();
    const closing = assert.rejects(h.close(), /email-policy-violation/);
    pending.release(200);
    await Promise.all([closing, work]);
    assert.deepEqual(h.cut, ["email-denied-account"]);
  });
});

describe("the email account before signing", () => {
  it("ties the account to the first enclave wallet", () => {
    checkedAccount({ wallets: [{ type: "enclave", address: from }] }, from);
    for (const wallet of [{}, { type: "iframe", address: from }, { type: "enclave", address: SEPOLIA.mana }])
      assert.throws(() => checkedAccount({ wallets: [wallet, { type: "enclave", address: from }] }, from));
  });
  it("refuses other signing and send routes, redirects and mixed batches even on another host", () => {
    const read = { method: "eth_getBalance", id: 1, jsonrpc: "2.0", params: [] };
    const send = { ...read, method: "eth_sendRawTransaction", params: ["0x01"] };
    assert.equal(route("/rpc/sepolia", "POST", [read, read]), "read");
    assert.equal(route("https://node.example/rpc/sepolia", "POST", read), "deny");
    assert.equal(route("https://node.example/rpc/sepolia", "POST", send), "deny");
    for (const path of ["/rpc/sepolia", "https://node.example/"]) {
      for (const body of [[read, send], [send], { ...read, method: "eth_sendTransaction" }, { method: "wallet_sendCalls" }, { method: "eth_sign" }, {}])
        assert.equal(route(path, "POST", body), "deny");
    }
    for (const path of ["v1/enclave-wallet/send-transaction", "v1/enclave-wallet/sign-message", "v1/transactions", "v1/enclave-wallet/sign-transaction?other"])
      assert.equal(route(service + path, "POST", {}), "deny");
    assert.equal(route(service + "v1/enclave-wallet/sign-transaction", "POST", {}), "sign");
    for (const status of [301, 302, 307, 308]) assert.throws(() => noRedirect(status));
  });
  it("permits only the two extra reads for a held email wearable purchase", async () => {
    const origin = "https://shop.example";
    const id = "UC-43f";
    const post = (path: string, body: object, dry: boolean, name = id) =>
      requestKind(new URL(path, origin), origin, "POST", body, name, "fetch", dry);
    for (const [path, body] of [["/shop-api/v1/purchase-offers", { lines: [] }], ["/content/entities/active", { pointers: [] }]] as const) {
      assert.equal(post(path, body, true), "read");
      assert.equal(post(path, body, false), "deny");
      assert.equal(post(path, body, true, "UC-43a"), "deny");
      assert.equal(post(path, body, false, "UC-43h"), "read");
      assert.equal(post("https://other.example" + path, body, true), "deny");
      assert.equal(post(path + "?later", body, true), "deny");
      assert.equal(requestKind(new URL(path, origin), origin, "PUT", body, id, "fetch", true), "deny");
    }
    for (const path of ["/internal/thirdweb-sign", "/shop-api/v1/trades", "/shop-api/v1/rentals-listings",
      "/shop-api/v1/executions", "/shop-api/v1/mana/actions"]) {
      assert.equal(post(path, { kind: "typedData", chainId: SEPOLIA.chain.id }, true), "deny");
    }
    const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: from, allowedTo: [SEPOLIA.mana], holds: true });
    wallet.allows = allowed;
    const gate = guardEmail(wallet, { caseId: id, nonce: 3, budget, pending: async () => 3 });
    let signed = false;
    await assert.rejects(gate.sign({ transactionPayload: tx }, async () => { signed = true; return "0x" as Hex; }));
    assert.ok(wallet.wanted[0]?.declined && !wallet.wanted[0].why);
    assert.equal(signed, false);
    assert.throws(() => gate.publish({}));
    await assert.rejects(gate.release("0x", async () => {}));
    assert.deepEqual(wallet.sent, []);
  });
  it("restricts Shop posts to the case", () => {
    const origin = "https://shop.example";
    const post = (path: string, id: string, body = {}) => requestKind(new URL(path, origin), origin, "POST", body, id);
    for (const id of ["UC-25k", "UC-27c", "UC-43h"]) {
      assert.equal(post("/content/entities/active", id, { pointers: [] }), "read");
      assert.equal(post("/shop-api/v1/purchase-offers", id, { lines: [] }), "read");
      assert.equal(post("/shop-api/v1/trades", id), id === "UC-25k" ? "deny" : "trade");
      assert.equal(post("/shop-api/v1/rentals-listings", id), "deny");
      assert.equal(post("/shop-api/v1/trades/other", id), "deny");
      assert.equal(post("https://other.example/shop-api/v1/trades", id), "deny");
    }
  });
  it("accepts only a bounded profile read on the Shop origin", () => {
    const faces = "/shop-api/v1/profiles/faces";
    const good = { ids: [from, SEPOLIA.mana] };
    assert.equal(route(faces, "POST", good), "read");
    assert.equal(route(faces, "POST", { ids: Array(100).fill(from) }), "read");
    for (const body of [null, {}, [from], { ids: [] }, { ids: Array(101).fill(from) }, { ids: [from, "other"] },
      { ids: [from, 2] }, { ids: [from], signed: true }, { ids: [from], method: "eth_call" },
      { jsonrpc: "2.0", method: "eth_chainId", params: [], id: 1 }])
      assert.equal(route(faces, "POST", body), "deny");
    for (const path of [faces + "?extra", faces + "/", "https://other.example" + faces])
      assert.equal(route(path, "POST", good), "deny");
    for (const method of ["GET", "HEAD", "PUT", "PATCH"]) assert.equal(route(faces, method, good), "deny");
  });
  it("aborts the SDK frame and analytics without forwarding either and records unexpected attempts", async () => {
    const origin = "https://shop.example";
    const client = "unit-client";
    const path = new URL("/sdk/2022-08-12/embedded-wallet", service).href;
    const url = path + "?clientId=" + client;
    const main = { parentFrame: () => null };
    const event = { url: "https://c.thirdweb.com/event", method: "POST", frame: main, nav: false, resource: "fetch" };
    const child = { parentFrame: () => main };
    const grandchild = { parentFrame: () => child };
    for (const dry of [true, false]) for (const test of [
      { ...event, allowed: true }, { ...event, method: "OPTIONS", allowed: true },
      { ...event, nav: true, resource: "document" }, { ...event, nav: true }, { ...event, resource: "document" },
      { ...event, url: event.url + "s" }, { ...event, url: event.url + "?other=1" },
      { ...event, method: "GET" }, { ...event, method: "PUT" }, { ...event, frame: child },
      { ...event, frame: grandchild, method: "OPTIONS" }, { ...event, top: "https://other.example" },
      { ...event, url: "https://other.thirdweb.com/event" }, { ...event, url: event.url + "/", method: "OPTIONS" },
      { allowed: true }, { client: undefined }, { client: "" }, { client: "other" },
      { url: path }, { url: path + "?clientId=" }, { url: url + "&extra=1" }, { url: url + "&clientId=" + client },
      { url: path + "/?clientId=" + client }, { url: service + "v1/enclave-wallet/send-transaction" },
      { frame: main }, { frame: grandchild }, { top: "https://other.example" }, { method: "POST" },
      { method: "OPTIONS" }, { resource: "fetch", nav: false }, { resource: "fetch" }, { nav: false },
    ]) {
      const cut: string[] = [];
      const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: from, holds: dry });
      let handle!: (route: unknown) => Promise<void>;
      const context = { route: async (_: string, handler: typeof handle) => { handle = handler; } };
      const page = { mainFrame: () => main, url: () => test.top ?? origin, evaluate: async () => "client" in test ? test.client : client };
      await protectEmail(context as never, page as never, origin, wallet, cut, { dry, mainnets: async () => {}, chain: {} as never, nonce: 3, pending: async () => 3, budget, rpc: origin, caseId: "UC-43h" });
      let aborted = 0, sent = 0;
      await handle({
        request: () => ({
          method: () => test.method ?? "GET", url: () => test.url ?? url, frame: () => test.frame ?? child,
          resourceType: () => test.resource ?? "document", isNavigationRequest: () => test.nav ?? true,
        }),
        abort: async () => { aborted++; }, fetch: async () => { sent++; }, fallback: async () => { sent++; },
      });
      assert.deepEqual([aborted, sent, cut.length, wallet.wanted.length], [1, 0, test.allowed ? 0 : 1, 0]);
    }
  });
  it("intercepts the real route sequence before any signing request leaves the context", async () => {
    for (const situation of ["hold", "session", "frame", "redirect", "send", "unknown", "sharded", "extra"]) {
      const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: from, allowedTo: [SEPOLIA.mana], holds: true });
      wallet.allows = allowed;
      const frame = {};
      const origin = "https://shop.example";
      const diagnostics = emailDiagnostics();
      const page = { mainFrame: () => frame, url: () => origin, evaluate: async () => "unit-client" };
      const cut: string[] = [];
      let handle!: (route: unknown) => Promise<void>;
      const context = { route: async (_: string, handler: typeof handle) => { handle = handler; } };
      await protectEmail(context as never, page as never, origin, wallet, cut, { nonce: 3, pending: async () => 3, budget, rpc: origin, caseId: "UC-43h", diagnostics });
      let forwarded = 0;
      const visit = async (url: string, get = false, iframe = false) => handle({
        request: () => ({
          method: () => get ? "GET" : "POST", url: () => url, frame: () => iframe ? { parentFrame: () => frame } : url.endsWith("/sign-transaction") && situation === "frame" ? {} : frame,
          resourceType: () => iframe ? "document" : "fetch", isNavigationRequest: () => iframe,
          allHeaders: async () => ({ authorization: "Bearer embedded-wallet-token:example", "x-client-id": !get && situation === "session" ? "another" : "example" }),
          postData: () => JSON.stringify(url.endsWith("/profiles/faces") ? { ids: [from] } : { transactionPayload: tx }),
        }),
        fetch: async (options: { maxRedirects: number }) => {
          assert.equal(options.maxRedirects, 0);
          forwarded++;
          return { ok: () => true, status: () => get && situation === "redirect" ? 307 : 200, json: async () => ({ wallets: [{ type: situation === "sharded" ? "sharded" : "enclave", address: from }] }) };
        },
        fulfill: async () => {}, abort: async () => {}, fallback: async () => { forwarded++; },
      });
      for (let i = 0; i < 3; i++) await visit(origin + "/shop-api/v1/profiles/faces");
      await visit(new URL("/sdk/2022-08-12/embedded-wallet?clientId=unit-client", service).href, true, true);
      if (situation !== "unknown") await visit(service + "2024-05-05/accounts", true);
      await visit("https://c.thirdweb.com/event");
      if (situation === "extra") await visit(service + "v1/enclave-wallet/sign-message");
      await visit(service + "v1/enclave-wallet/" + (situation === "send" ? "send-transaction" : "sign-transaction"));
      assert.equal(forwarded, situation === "unknown" ? 3 : 4, situation);
      if (situation === "sharded") assert.match(cut.join(), /iframe/i);
      if (situation === "hold") {
        assert.deepEqual(diagnostics.aborted, ["sdk-frame", "analytics"]);
        assert.equal(wallet.wanted[0]?.declined, true);
        assert.equal(wallet.submissions, 0);
        assert.deepEqual(wallet.sent, []);
        assert.deepEqual(wallet.signed, []);
      }
      assert.equal(wallet.wanted.length, situation === "hold" ? 1 : 0);
      assert.equal(cut.length === 0, situation === "hold");
    }
  });
  it("checks chain, exact call, fees, nonce, type, value and extensions", () => {
    const check = (patch: object) => checkedTransaction({ transactionPayload: { ...tx, ...patch } }, 3, budget);
    assert.equal(check({}).nonce, 3);
    for (const bad of [{ chainId: "0x1" }, { nonce: "0x2" }, { value: "0x1" }, { type: 4 }, { accessList: [] }, { gas: "0x200000" },
      { maxFeePerGas: toHex(parseEther("1")) }, { maxPriorityFeePerGas: "0x101" }, { data: tx.data + "00" }, { from }])
      assert.throws(() => check(bad));
    assert.throws(() => checkedTransaction({ transactionPayload: tx }, 3, 5n));
  });
  it("offers no more for gas than the run's limit", (t) => {
    t.after(() => capGas(MAX_GWEI));
    const at = (gwei: string) => checkedTransaction({ transactionPayload: { ...tx, maxFeePerGas: toHex(parseGwei(gwei)) } }, 3, parseEther("1"));
    assert.ok(at("2"));
    capGas(1);
    assert.ok(at("1"));
    assert.throws(() => at("1.1"), /outside the gas budget/);
  });
  it("holds the approved request without gas, and refuses a different recipient or amount before signing", async () => {
    for (const patch of [{}, { to: SEPOLIA.marketplace }, { data: approve(from) }, { data: approve(undefined, "2") }]) {
      const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: from, allowedTo: [SEPOLIA.mana], holds: true });
      wallet.allows = allowed;
      const gate = guardEmail(wallet, { nonce: 3, budget, pending: async () => 3 });
      let signed = 0;
      await assert.rejects(gate.sign({ transactionPayload: { ...tx, ...patch } }, async () => { signed++; return "0x" as Hex; }));
      assert.equal(signed, 0);
      assert.ok(wallet.wanted[0]?.declined);
      assert.equal(!!wallet.wanted[0]?.why, !!Object.keys(patch).length);
    }
  });
});

describe("what the email account can send", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const unsigned = checkedTransaction({ transactionPayload: tx }, 3, budget);
  const walletFor = () => {
    const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: account.address, allowedTo: [SEPOLIA.mana], holds: false });
    wallet.allows = allowed;
    return wallet;
  };
  const gateFor = (pending = async () => 3, wallet = walletFor()) => guardEmail(wallet, { nonce: 3, budget, pending });
  it("lets a paid purchase send its purchase alone, and only once", async () => {
    const call = (to: string, functionName: string, args: readonly unknown[], nonce = 3) => ({ transactionPayload: { ...tx, nonce: toHex(nonce), to, data: encodeFunctionData({ abi: CALLS, functionName, args } as never) } });
    const accept = (nonce?: number) => call(SEPOLIA.marketplace, "accept", [[]], nonce);
    const start = (id: string) => {
      const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: account.address, allowedTo: [SEPOLIA.mana, SEPOLIA.marketplace, SEPOLIA_LAND], holds: false });
      wallet.allows = () => null;
      let nonce = 3;
      const receipt = async ({ hash }: { hash: Hex }) => ({ status: "success", transactionHash: hash, from: account.address, gasUsed: 1n, effectiveGasPrice: 1n });
      const gate = guardEmail(wallet, { caseId: id, nonce: 3, budget, pending: async () => nonce, mainnets: async () => {}, chain: { getTransactionReceipt: receipt } as never });
      const signs = async (body: ReturnType<typeof call>) => {
        let raw: Hex | undefined;
        await gate.sign(body, async () => raw = await account.signTransaction(checkedTransaction(body, nonce, budget)));
        return raw!;
      };
      return { gate, signs, mined: () => nonce++ };
    };
    for (const other of [call(SEPOLIA_LAND, "setApprovalForAll", [SEPOLIA.marketplace, true]),
      call(SEPOLIA_LAND, "transferFrom", [account.address, from, 1n])])
      await assert.rejects(start("UC-25j").signs(other), /email-call-unexpected/);
    await assert.rejects(start("UC-31c").signs(accept()), /email-call-unexpected/);
    const paid = start("UC-25j");
    await paid.gate.release(await paid.signs(accept()), async raw => keccak256(raw));
    paid.mined();
    await assert.rejects(paid.signs(accept(4)), /email-call-unexpected/);
    await paid.gate.finish();
  });
  it("lets a paid sale or rental send its permission first, and then its payment alone", async () => {
    const call = (to: string, functionName: string, args: readonly unknown[], nonce = 3) => ({ transactionPayload: { ...tx, nonce: toHex(nonce), to, data: encodeFunctionData({ abi: CALLS, functionName, args } as never) } });
    const allows = (nonce?: number) => call(SEPOLIA_LAND, "setApprovalForAll", [SEPOLIA.marketplace, true], nonce);
    const accept = (nonce?: number) => call(SEPOLIA.marketplace, "accept", [[]], nonce);
    const start = (receipts = "success", most = budget * 3n, lag?: { ms: number; every: number }, asked = () => {}, count = (now: number) => now) => {
      const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: account.address, allowedTo: [SEPOLIA.mana, SEPOLIA.marketplace, SEPOLIA_LAND], holds: false });
      wallet.allows = () => null;
      let nonce = 3;
      const receipt = async ({ hash }: { hash: Hex }) => (asked(), { status: receipts, transactionHash: hash, from: account.address, gasUsed: 1n, effectiveGasPrice: 1n });
      const gate = guardEmail(wallet, { caseId: "UC-27d", lag, nonce: 3, budget: most, pending: async () => count(nonce), mainnets: async () => {}, chain: { getTransactionReceipt: receipt } as never });
      const sends = async (body: ReturnType<typeof call>) => {
        let raw: Hex | undefined;
        await gate.sign(body, async () => raw = await account.signTransaction(checkedTransaction(body, nonce, budget)));
        await gate.release(raw!, async bytes => keccak256(bytes));
        nonce++;
      };
      return { gate, sends };
    };
    const both = start();
    await both.sends(allows());
    await assert.rejects(both.sends(allows(4)), /email-call-unexpected/);
    await both.sends(accept(4));
    for (const more of [accept(5), allows(5)]) await assert.rejects(both.sends(more), /email-call-unexpected/);
    await both.gate.finish();
    const alone = start();
    await alone.sends(accept());
    await assert.rejects(alone.sends(allows(4)), /email-call-unexpected/);
    // The permission needs its own cost and the whole payment at the same fee. Short of that by 1 wei, nothing is signed.
    const fee = BigInt(tx.maxFeePerGas);
    const needed = (BigInt(tx.gas) + paymentGas("accept")) * fee;
    const short = start("success", needed - 1n);
    await assert.rejects(short.sends(allows()), /email-payment-budget/);
    await short.gate.finish();
    const enough = start("success", needed);
    const payment = (gas: bigint) => ({ transactionPayload: { ...accept(4).transactionPayload, gas: toHex(gas) } });
    await enough.sends(allows());
    await assert.rejects(enough.sends(payment(paymentGas("accept") + 1n)), /email-payment-gas|outside the gas budget/);
    await enough.sends(payment(paymentGas("accept")));
    await enough.gate.finish();
    const roomy = start();
    await roomy.sends(allows());
    await assert.rejects(roomy.sends(payment(paymentGas("accept") + 1n)), /email-payment-gas/);
    // A node that is behind is asked again, for a short time. Any other answer stops the payment at once.
    const behind = (fails: number, error: Error = new TransactionReceiptNotFoundError({ hash: `0x${"0".repeat(64)}` })) => {
      let reads = 0;
      const late = start("success", budget * 3n, { ms: fails === Infinity ? 40 : 10_000, every: 1 }, () => { if (reads++ < fails) throw error; });
      return { ...late, reads: () => reads };
    };
    const late = behind(2);
    await late.sends(allows());
    await late.sends(accept(4));
    assert.equal(late.reads(), 3);
    for (const [fails, error, most] of [[Infinity, undefined, Infinity], [1, new Error("unavailable"), 1]] as const) {
      const never = behind(fails, error);
      await never.sends(allows());
      await assert.rejects(never.sends(accept(4)), error ? /unavailable/ : /could not be found/);
      assert.ok(never.reads() <= most);
    }
    // The same for the count of its transactions, and never when it is ahead.
    let reads = 0;
    const counts = (answer: (now: number) => number, ms = 40) => start("success", budget * 3n, { ms, every: 1 }, undefined, answer);
    await counts(now => reads++ < 2 ? now - 1 : now, 10_000).sends(allows());
    for (const by of [-1, 1]) await assert.rejects(counts(now => now + by).sends(allows()), /the nonce or the step changed/);
    const reverted = start("reverted");
    await reverted.sends(allows());
    await assert.rejects(reverted.sends(accept(4)), /email-receipt-invalid/);
  });
  it("fails closed on a lost response and on a signature the page never submitted", async () => {
    const gate = gateFor();
    await assert.rejects(gate.sign({ transactionPayload: tx }, async () => { throw new Error(); }));
    await assert.rejects(gate.finish());
    await assert.rejects(gate.sign({ transactionPayload: tx }, async () => account.signTransaction(unsigned)));
    const signed = gateFor();
    await signed.sign({ transactionPayload: tx }, async () => account.signTransaction(unsigned));
    await assert.rejects(signed.finish());
  });
  it("releases the approved bytes exactly once, including concurrent attempts", async () => {
    const raw = await account.signTransaction(unsigned);
    let sends = 0;
    const wallet = walletFor();
    const recorded: string[] = [];
    wallet.onDispatched = (hash, via) => {
      recorded.push(via + " " + hash);
      return () => {};
    };
    const submit = async (value: Hex) => {
      assert.deepEqual(recorded, ["wallet " + keccak256(value)]);
      sends++;
      return keccak256(value);
    };
    const gate = gateFor(undefined, wallet);
    await assert.rejects(gate.release(raw, submit));
    await gate.sign({ transactionPayload: tx }, async () => raw);
    const other = await account.signTransaction({ ...unsigned, nonce: unsigned.nonce + 1 });
    await assert.rejects(gate.release(other, submit), /no transaction approved/);
    await assert.rejects(gate.release("0x01", submit), /no transaction approved/);
    assert.equal(sends, 0);
    const first = gate.release(raw, submit);
    await assert.rejects(gate.release(raw, submit));
    assert.equal(await first, keccak256(raw));
    await assert.rejects(gate.release(raw, submit));
    assert.equal(sends, 1);
  });
  it("keeps a signature with the step that requested it", async () => {
    const wallet = walletFor();
    const gate = gateFor(undefined, wallet);
    const raw = await account.signTransaction(unsigned);
    await gate.sign({ transactionPayload: tx }, async () => raw);
    wallet.allows = () => {};
    await assert.rejects(gate.release(raw, async () => keccak256(raw)), /step changed/);
    assert.equal(wallet.submissions, 0);
  });
  it("counts a different hash from the node as a lost submission and refuses a repeat", async () => {
    const wallet = walletFor();
    const gate = gateFor(undefined, wallet);
    const raw = await account.signTransaction(unsigned);
    await gate.sign({ transactionPayload: tx }, async () => raw);
    await assert.rejects(gate.release(raw, async () => keccak256("0x01")), /did not confirm/);
    await assert.rejects(gate.release(raw, async () => keccak256(raw)), /no transaction approved/);
    assert.equal(wallet.lost, 1);
    assert.equal(wallet.submissions, 1);
    assert.deepEqual(wallet.sent, []);
  });
  it("refuses a second signature and a changed nonce before broadcast", async () => {
    const raw = await account.signTransaction(unsigned);
    let nonce = 3;
    const gate = gateFor(async () => nonce);
    await gate.sign({ transactionPayload: tx }, async () => raw);
    await assert.rejects(gate.sign({ transactionPayload: tx }, async () => raw));
    nonce++;
    await assert.rejects(gate.release(raw, async () => keccak256(raw)));
  });
  it("refuses a wrong signer, a different chain, value, fee, nonce or call in the signed bytes", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const sign = (raw: Hex) => gateFor().sign({ transactionPayload: tx }, async () => raw);
    await assert.rejects(sign(await other.signTransaction(unsigned)));
    for (const patch of [{ chainId: 1 }, { nonce: 4 }, { value: 1n }, { gas: 12345n }, { maxFeePerGas: 300n }, { to: from }, { data: approve(from) }])
      await assert.rejects(sign(await account.signTransaction({ ...unsigned, ...patch })));
  });
});

describe("the email account around a run", () => {
  it("requires both mainnets and zero balances for every asset on the list", async () => {
    const rpc = { ethereum: "https://main.example", polygon: "https://polygon.example" };
    const read = async (url: string, method: string) => method === "eth_chainId" ? url === rpc.ethereum ? "0x1" : "0x89" : method === "eth_call" ? toHex(0n, { size: 32 }) : "0x0";
    await checkMainnets(from, rpc, read);
    await assert.rejects(checkMainnets(from, {}, read));
    await assert.rejects(checkMainnets(from, rpc, async () => { throw new Error(); }));
    for (const network of Object.values(rpc)) {
      for (const fault of ["chain", "missing", "malformed", "failed"]) {
        await assert.rejects(checkMainnets(from, rpc, async (url, method) => {
          if (url !== network) return read(url, method);
          if (fault === "chain") return method === "eth_chainId" ? "0x2" : read(url, method);
          if (method === "eth_chainId") return read(url, method);
          if (fault === "failed") throw new Error();
          return fault === "missing" ? undefined : "0x00";
        }));
      }
    }
    for (let funded = 0; funded < 7; funded++) {
      let i = 0;
      await assert.rejects(checkMainnets(from, rpc, async (url, method) => method !== "eth_chainId" && i++ === funded ? method === "eth_call" ? toHex(1n, { size: 32 }) : "0x1" : read(url, method)));
    }
  });
  it("detects a changed nonce, fee, MANA or LAND, even when the count is right", () => {
    const expected = { nonce: 2, gas: 20n, mana: 5n, lands: ["1", "3"] };
    compareHoldings(expected, { ...expected, lands: ["3", "1"] });
    for (const patch of [{ nonce: 3 }, { gas: 19n }, { mana: 6n }, { lands: ["2", "3"] }, { lands: ["1"] }])
      assert.throws(() => compareHoldings(expected, { ...expected, ...patch }));
  });
});

describe("offers from the email account", () => {
  for (const id of ["UC-43h", "UC-27c"]) it(id + " checks the exact permission and always cancels its own offer", () => {
    const s = CASES.find(s => s.id === id)!;
    assert.ok(s.sends && s.email && !s.blocked);
    const paid = onPaper(s, true);
    assert.ok(paid.some(s => s.always && s.asks && /cancel/i.test(s.name)));
    assert.ok(onPaper(s)[0]!.name.includes("simulated allowance"));
    assert.ok(!paid[0]!.name.includes("simulated"));
    const offer = paid.find(s => s.stops)!;
    const asked = (amount: bigint) => ({ what: "to approve and pay the gas", contract: SEPOLIA.mana, call: { name: "approve", args: [SEPOLIA.marketplace, amount] } });
    assert.throws(() => onPaper(s).find(s => s.stops)!.stops!(asked(parseEther("1"))));
    offer.stops!(asked(parseEther("1")));
    assert.throws(() => offer.stops!(asked(parseEther("1") + 1n)));
  });
});

it("holds the email purchase and keeps selling and transferring blocked on Sepolia", () => {
  const purchase = CASES.find(s => s.id === "UC-43f")!;
  assert.ok(purchase.email && !purchase.sends && !purchase.blocked);
  assert.equal(onPaper(purchase).filter(step => step.stops).length, 1);
  for (const id of ["UC-43g", "UC-43i"]) {
    const s = CASES.find(s => s.id === id)!;
    assert.ok(s.email && !s.sends && onPaper(s)[0]!.blocked);
    assert.match(s.blocked!, /mainnet/);
  }
});

describe("a NAME that an email account transfers", () => {
  const name = { contract: SEPOLIA_NAMES, tokenId: "7" };
  const to = SEPOLIA.mana;
  const asked = (args: unknown[], over = {}) => ({ what: "to send it and pay the gas", by: { from, chain: SEPOLIA.chain.id }, contract: SEPOLIA_NAMES, call: { name: "reclaim", args }, ...over }) as never;
  it("holds the handover of this NAME's record, to that address alone", () => {
    handsRecord(name, to)(asked([7n, to]));
    for (const wrong of [asked([8n, to]), asked([7n, from]), asked([7n, to], { contract: SEPOLIA.mana }), asked([7n, to], { call: { name: "transferFrom", args: [from, to, 7n] } })])
      assert.throws(() => handsRecord(name, to)(wrong));
  });
  it("never sends, and stops once", () => {
    const s = CASES.find(s => s.id === "UC-33d")!;
    assert.ok(s.email && !s.sends && !s.blocked && !payableEmail("UC-33d"));
    assert.equal(onPaper(s).filter(step => step.stops).length, 1);
  });
  it("may read prices in a run without gas alone", () => {
    const url = new URL("https://shop.example/shop-api/v1/purchase-offers");
    assert.equal(requestKind(url, url.origin, "POST", { lines: [] }, "UC-33d", "", true), "read");
    assert.equal(requestKind(url, url.origin, "POST", { lines: [] }, "UC-33d"), "deny");
  });
  it("needs one fee for the two transactions", () => {
    nameReview("Network fee for both\nabout 0.0001 ETH · up to 0.0002 ETH", "A NAME takes two transactions: first…");
    assert.throws(() => nameReview("Network fee\nabout 0.0001 ETH · up to 0.0002 ETH", "A NAME takes two transactions"));
    assert.throws(() => nameReview("Network fee for both\nabout 0.0001 ETH · up to 0.0002 ETH", ""));
  });
});

it("selects only a live V3 resale from another account on Sepolia", async t => {
  const nft = { owner: SEPOLIA.mana, contractAddress: AMOY.marketplace, tokenId: "7" };
  const order = { ...nft, tradeId: "sale", marketplaceAddress: SEPOLIA.marketplace, chainId: SEPOLIA.chain.id, status: "open", price: String(parseEther("1")) };
  const rows = [
    { nft, order: { ...order, tradeId: undefined } }, { nft, order: { ...order, marketplaceAddress: SEPOLIA.spenders[1] } },
    { nft, order: { ...order, chainId: AMOY.chain.id } }, { nft: { ...nft, owner: from }, order },
    { nft, order: { ...order, status: "cancelled" } }, { nft, order: { ...order, tokenId: "8" } },
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url.includes("/nfts?") && url.includes("category=wearable") && url.includes("network=ETHEREUM"));
    assert.ok(!init.method || init.method === "GET");
    return Response.json({ data: rows });
  });
  const pick = () => wearableForSale("https://shop.example", from, parseEther("5"));
  await assert.rejects(pick, /No wearable is on sale on Ethereum's test network with the current marketplace/);
  rows.push({ nft, order });
  const sale = await pick();
  assert.equal(sale.token.tokenId, "7");
  assert.equal(sale.price, "1");
});

describe("one LAND purchase from an email account", () => {
  it("requires a 1 MANA price, ETH fee estimate and upper bound in the email preview", () => {
    const fee = "about 0.0001 ETH\nup to 0.0002 · Approve + Buy";
    previewFigures("1", fee);
    previewFigures("1\n$0.30", fee);
    for (const price of ["11", "1.5", "0", ""]) assert.throws(() => previewFigures(price, fee));
    for (const missing of ["about 0.0001 ETH", "up to 0.0002", "about 0.0001 POL up to 0.0002"])
      assert.throws(() => previewFigures("1", missing));
  });
  it("refuses a second purchase in the same paid selection", () => {
    const ids = ["UC-25j", "UC-27e"];
    assert.throws(() => onePurchase(ids));
    for (const id of ids) {
      onePurchase([id]);
      const s = CASES.find(s => s.id === id)!;
      const steps = onPaper(s, true);
      assert.equal(steps.filter(x => x.name.includes("buys B's LAND")).length, 1);
      assert.ok(steps.some(x => x.name.includes("B is notified: the token sold")));
      assert.ok(steps.some(x => x.name.includes("A owns it on chain")));
      // The order matters: the page is opened and reloaded only after the dialog has named A as the owner.
      const bought = steps.findIndex(x => x.name.includes("buys B's LAND"));
      assert.match(steps[bought + 1]!.name, /offers My items once the chain names A/);
      assert.match(steps[bought + 2]!.name, /offers no Buy: right after closing the dialog, and then after a reload/);
      const dry = onPaper(s);
      assert.ok(dry.every(step => !step.blocked && !step.asks));
      assert.equal(dry.filter(step => step.stops).length, 1);
      assert.match(dry[0]!.name, /simulated listing/);
      assert.equal(dry[0]!.name.includes("simulated open offer"), id === "UC-27e");
      assert.match(dry.at(-1)!.name, /Authorize and buy/);
      const approve = (v: bigint) => ({ what: "to approve and pay the gas", contract: SEPOLIA.mana, call: { name: "approve", args: [SEPOLIA.marketplace, v] } });
      dry.at(-1)!.stops!(approve(parseEther("1")));
      assert.throws(() => dry.at(-1)!.stops!(approve(parseEther("2"))));
    }
  });
  it("checks the allowance before the offer warning, restores exactly one MANA and cancels last", () => {
    const steps = onPaper(CASES.find(s => s.id === "UC-27e")!, true);
    const zero = steps.findIndex(s => s.name.includes("0 MANA"));
    const restore = steps.findIndex(s => s.name.includes("Authorize again"));
    assert.ok(zero > 0 && restore > zero);
    assert.ok(steps.at(-1)?.always && steps.at(-1)?.name.includes("cancels"));
    const ask = (v: bigint) => ({ what: "to approve and pay the gas", contract: SEPOLIA.mana, call: { name: "approve", args: [SEPOLIA.marketplace, v] } });
    steps[restore]!.stops!(ask(parseEther("1")));
    assert.throws(() => steps[restore]!.stops!(ask(parseEther("2"))));
  });
  it("keeps rental listings separate from sales, with removal even if a check fails", () => {
    for (const id of ["UC-28d", "UC-28e"]) {
      const steps = onPaper(CASES.find(s => s.id === id)!, true);
      assert.ok(steps.some(s => s.always && s.name.includes("removes the rental")));
      assert.equal(steps.some(s => s.name.includes("Edit rent listing")), id === "UC-28e");
      const origin = "https://shop.example";
      const post = (path: string) => requestKind(new URL(path, origin), origin, "POST", {}, id);
      assert.equal(post("/shop-api/v1/rentals-listings"), "rental");
      assert.equal(post("/shop-api/v1/trades"), "deny");
    }
  });
  it("uses the reviewed fee on a sale or rental and names a changed rate", () => {
    assert.equal(netOfOne(25_000n), parseEther("0.975"));
    assert.throws(() => netOfOne(30_000n), /fee is now 3%/);
    assert.throws(() => netOfOne(0n), /fee is now 0%/);
  });
  it("transfers only the purchased parcel and sells only the shared one to B", () => {
    for (const id of ["UC-31c", "UC-27d"]) {
      const steps = onPaper(CASES.find(s => s.id === id)!, true);
      assert.ok(steps[0]?.name.includes(id === "UC-31c" ? "purchased" : "selected"));
      assert.ok(steps.some(s => s.name === "B owns it on chain"));
      assert.ok(steps.some(s => s.name.endsWith("it received the land")));
    }
  });
  it("removes the old sale before the second price and cleans up on failure", () => {
    for (const id of ["UC-26d", "UC-26e"]) {
      const steps = onPaper(CASES.find(s => s.id === id)!, true);
      assert.equal(steps.filter(s => s.name.startsWith("A removes")).length, id === "UC-26e" ? 2 : 1);
      assert.ok(steps.some(s => s.always && s.asks));
      if (id === "UC-26e") assert.ok(steps.findIndex(s => s.name.startsWith("A removes")) < steps.findIndex(s => s.name.includes("1.5 MANA")));
    }
  });
});

it("tries a removal once more, and only if it stopped before anything was sent", async () => {
  for (const kind of ["signed", "rentals"] as const) {
    const wallet = { signed: [] as object[], rentals: [] as object[], sent: [] as string[], submissions: 0 };
    const listings = removals(() => wallet as never, kind);
    assert.ok(!listings.left());
    wallet[kind].push({});
    let pressed = 0;
    const stops = async () => { pressed++; throw new Error("the button never worked"); };
    const sends = async () => { pressed++; wallet.submissions++; wallet.sent.push("0x01"); };
    assert.ok(listings.left());
    await assert.rejects(listings.remove(stops), /never worked/);
    assert.equal(pressed, 2);
    await assert.rejects(listings.remove(async () => {}), /no listing cancellation/);
    assert.ok(listings.left());
    pressed = 0;
    await listings.remove(() => pressed ? sends() : stops());
    assert.equal(pressed, 2);
    assert.ok(!listings.left());
    // A cancellation whose reply was lost may have been sent: it isn't pressed again.
    wallet[kind].push({});
    pressed = 0;
    await assert.rejects(listings.remove(async () => { wallet.submissions++; await stops(); }), /never worked/);
    assert.equal(pressed, 1);
    assert.ok(!listings.left());
  }
});

it("the removal of a rental looks at the rentals that were signed, and opens the page for each one left", async () => {
  for (const id of ["UC-28d", "UC-28e"]) for (const signed of [0, 1]) {
    let opened = 0;
    const page = { getByTestId: () => ({ getByRole: () => ({ and: () => ({}) }), locator: () => ({}) }), getByRole: () => ({}) };
    const wallet = { signed: [], rentals: Array(signed).fill({}), sent: [], submissions: 0 };
    const steps = CASES.find(s => s.id === id)!.steps({ gas: true, get sites() { opened++; throw new Error("the page didn't open"); }, a: { name: "A", page, wallet, address: SEPOLIA.mana }, b: { name: "B", page, wallet, address: SEPOLIA.mana }, parcels: {} } as never);
    const removes = steps.find(s => s.name === "A removes the rental listing")!;
    const run = () => removes.run({ shot: async () => {} } as never);
    if (signed) await assert.rejects(run(), /didn't open/);
    else assert.equal(await run(), "There is no open listing");
    assert.equal(opened, signed * 2);
  }
});

describe("claiming the email account's rented parcel", () => {
  it("only takes the one-day terms signed in this run, in either direction", () => {
    const land = { contract: SEPOLIA_LAND, tokenId: "6" };
    const listing = {
      signer: from, contractAddress: land.contract, tokenId: 6n, expiration: 123n, indexes: [1n, 2n, 3n],
      minDays: [1n, 7n], maxDays: [1n, 7n], pricePerDay: [parseEther("1"), parseEther("1")], target: "0x0", signature: "0x1b",
    };
    const owner = { address: from, wallet: { rentals: [{ ...land, signature: listing.signature, index: "3", message: listing }] } };
    const tenant = { address: SEPOLIA.mana };
    for (const pays of [true, false]) {
      const stop = takeDay((pays ? { a: tenant, b: owner } : { a: owner, b: tenant }) as never, land, pays);
      const ask = (change: object, fingerprint = "0x0") => stop({
        what: "to rent and pay the gas", contract: SEPOLIA_RENTALS,
        call: { name: "acceptListing", args: [{ ...listing, ...change }, tenant.address, 0n, 1n, fingerprint] },
      });
      ask({});
      for (const bad of [{ signature: "0x1c" }, { expiration: 124n }, { indexes: [1n, 5n, 3n] },
        { minDays: [1n, 6n] }, { maxDays: [2n, 7n] }, { target: from }, { signer: tenant.address }]) assert.throws(() => ask(bad));
      assert.throws(() => ask({}, "0x01"));
      for (const [signed, posted] of [["0x00", "0x1b"], ["0x01", "0x1c"]] as const) {
        owner.wallet.rentals[0]!.signature = signed;
        ask({ signature: posted });
        assert.throws(() => ask({ signature: signed }));
      }
      owner.wallet.rentals[0]!.signature = listing.signature;
    }
  });
  it("only starts after expiry with the selected parcel in Rentals, and then checks A as lessor", async () => {
    let time = 10n;
    let tenant = SEPOLIA.mana;
    let owner = from;
    let holder: string = SEPOLIA_RENTALS;
    const chain = {
      getBlock: async () => ({ number: 7n, timestamp: time }),
      readContract: async (read: { blockNumber: bigint; functionName: string; args: unknown[] }) => {
        assert.equal(read.blockNumber, 7n);
        if (read.functionName === "ownerOf") {
          assert.deepEqual(read.args, [6n]);
          return holder;
        }
        assert.equal(read.functionName, "getRental");
        assert.deepEqual(read.args, [SEPOLIA_LAND, 6n]);
        return [owner, tenant, 10n];
      },
    };
    const mail = CASES.find(s => s.id === "UC-30c")!;
    const claim = emailRentalPhase(mail, "claim", chain as never, "6");
    const pending = () => claim.pending!("", { gas: true, a: AMOY.marketplace, b: SEPOLIA.mana });
    const check = () => claim.steps({ gas: true, a: { address: from }, b: { address: SEPOLIA.mana }, parcels: { rental: "6" }, chain } as never)[0]!.run({} as never);
    assert.match((await pending())!, /block after/);
    await assert.rejects(check(), Waiting);
    time++;
    holder = from;
    assert.ok(await pending());
    holder = SEPOLIA_RENTALS;
    tenant = from;
    assert.ok(await pending());
    tenant = SEPOLIA.mana;
    owner = AMOY.marketplace;
    await assert.rejects(check(), Waiting);
    owner = from;
    assert.equal(await pending(), null);
    await check();
    assert.equal(onPaper(claim, true).filter(s => s.stops).length, 1);
    assert.ok(onPaper(claim).every(s => s.blocked));
  });
});

describe("the first sale in My store", () => {
  it("recognises the capital letters on the button and still checks the action", () => {
    for (const [label, first] of [["Enable & put on sale", true], ["Put on sale", false]] as const) {
      assert.ok(saleButton(label, first));
      assert.ok(saleButton(label.toUpperCase(), first));
      assert.ok(!saleButton(label.toUpperCase(), !first));
      assert.ok(!saleButton(label + " again", first));
    }
  });
});

describe("an email buyer who has MANA but no ETH", () => {
  it("only changes what the page sees", () => {
    const example = CASES.find(s => s.id === "UC-25k")!;
    assert.ok(example.email && !example.sends && !example.blocked && !example.signedOut);
    assert.ok(onPaper(example).some(step => /page.*0 ETH/i.test(step.name)));
    assert.ok(onPaper(example).every(step => !step.stops && !step.asks));
  });
  it("requires a zero balance, even next to an estimate of the fee", () => {
    assert.ok(zeroFeeBalance("About 0.001 ETH · Up to 0.002 ETH · you\u00a0have\u00a00"));
    assert.ok(!zeroFeeBalance("Up to 0.002 ETH · you have 0.1"));
    assert.ok(!zeroFeeBalance("About 0 ETH"));
  });
});
