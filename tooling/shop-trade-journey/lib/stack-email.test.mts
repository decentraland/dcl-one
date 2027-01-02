import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { API } from "typescript/unstable/sync";
import * as ts from "typescript/unstable/ast";

import { once } from "node:events";
import { createServer } from "node:http";
import { request } from "node:https";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { envelope, exactCall, judge } from "./amoy-intent.mts";
import { initiate, complete, loginExchange } from "./email-login.mts";
import { authRequest, checkCode, cleanLogin, emailIntent, emailSession, localClient, serverLock, throughSite } from "./stack-email.mts";
import { browserIntent, terms } from "./stack-send.mts";
import { endpoint, gateway, laneCertificate, polygonMana, type LocalReads, type Store } from "./stack-gateway.mts";
import { hex, pins } from "./stack-cache.mts";
import { Lifetime, localFailure } from "./stack-life.mts";
import { shownBalance } from "./stack-purchase.mts";
import { chromium, type Page, type Request } from "playwright-core";
import type { TestnetWallet } from "./wallet.mts";

import { browserTraffic, visit, walletBalance } from "./stack-browser.mts";

test("only the local launcher can import the simulated login, including type and dynamic imports", () => {
  const root = resolve(import.meta.dirname, "..");
  const entries = ["build-local", "collections", "grant-credits-signer", "history", "journey", "local",
    "prepare-cache", "scan-stack", "scenario", "uc-01h-reads"].map(x => x + ".mts");
  assert.deepEqual(readdirSync(root).filter(x => /\.[cm]?[jt]s$/.test(x)).sort(), entries);
  const api = new API();
  try {
    const { program } = api.updateSnapshot({ openProjects: [resolve(root, "tsconfig.json")] }).getProjects()[0];
    const edges = new Map<string, string[]>();
    function imports(path: string) {
      const known = edges.get(path);
      if (known) return known;
      const file = program.getSourceFile(path);
      assert.ok(file, path);
      const next: string[] = [];
      function add(value: ts.Node) {
        assert.ok(value && ts.isStringLiteral(value), "computed import in " + path);
        if (value.text.startsWith(".")) next.push(resolve(dirname(path), value.text));
        else assert.match(value.text, /^(node:|viem(?:\/|$)|playwright-core$)/);
      }
      function walk(n: ts.Node) {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
          if (n.moduleSpecifier) add(n.moduleSpecifier);
        } else if (ts.isImportTypeNode(n)) {
          assert.ok(ts.isLiteralTypeNode(n.argument));
          add(n.argument.literal);
        } else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(n.expression) && n.expression.text === "require"))) add(n.arguments[0]);
        else assert.ok(!ts.isImportEqualsDeclaration(n));
        n.forEachChild(walk);
      }
      walk(file);
      edges.set(path, next);
      return next;
    }
    for (const entry of [...entries, "lib/amoy-run.mts"]) {
      const seen = new Set([resolve(root, entry)]);
      for (const file of seen) for (const dependency of imports(file)) seen.add(dependency);
      assert.equal(seen.has(resolve(root, "lib/stack-email.mts")), entry === "local.mts", entry);
    }
  } finally { api.close(); }
});

const fresh = () => privateKeyToAccount(generatePrivateKey());
const origin = "https://127.0.0.1:4123";
const otherSite = new URL(origin);
otherSite.hostname = "shop.example.test";

test("the simulation refuses any remote site, URL credentials, a different port or an imitated lane", async () => {
  for (const host of ["localhost", "[::1]", "192.168.1.2", "192.0.2.1", otherSite.hostname, "127.1"]) {
    await assert.rejects(throughSite(origin.replace("127.0.0.1", host), 4123, Buffer.alloc(0), "amoy"), /refused/);
  }
  for (const url of [origin.replace(":4123", ":4124"), origin.replace("//", "//user@"), origin.replace("https", "http")])
    await assert.rejects(throughSite(url, 4123, Buffer.alloc(0), "amoy"), /refused/);
  for (const name of ["E2E_ENV_FILE", "INBOX_ADDRESS", "IMAP_HOST", "THIRDWEB_SECRET_KEY", "NODE_POSTURE"])
    assert.throws(() => cleanLogin({ [name]: "mirror" }));
  const buyer = fresh();
  const fake = { buyer, lane: { actors: { email: buyer } } } as Store;
  assert.throws(() => emailSession({ store: fake } as LocalReads, 4123, "local"));
});

test("only login POSTs and their preflights from the original page are simulated", () => {
  const client = localClient();
  assert.throws(() => checkCode(complete, "another", "expected"));
  checkCode(complete, "expected", "expected");
  const headers = { origin, "content-type": "application/json", "x-client-id": client };
  const page = new URL("/auth/login", origin);
  for (const url of [initiate, complete]) {
    const allow = (extra = {}, main = true, redirect = false) =>
      authRequest(url, "POST", { ...headers, ...extra }, client, origin, page, main, redirect);
    assert.equal(allow(), "login");
    const options = { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-client-id" };
    assert.equal(authRequest(url, "OPTIONS", options, client, origin, page, true, false), "preflight");
    assert.throws(() => allow({}, false));
    assert.throws(() => allow({}, true, true));
    for (const extra of [{ origin: otherSite.origin }, { "x-client-id": "foreign" }, { authorization: "unexpected" }])
      assert.throws(() => allow(extra));
    for (const bad of [url + "?other", otherSite.href, origin + "/event", "https://192.0.2.1/"])
      for (const verb of ["POST", "OPTIONS", "GET"])
        assert.throws(() => authRequest(bad, verb, { ...headers, ...options }, client, origin, page, true, false));
  }
  const sign = origin + "/internal/thirdweb-sign";
  assert.equal(authRequest(sign, "POST", headers, client, origin, page, true, false), "sign");
  assert.throws(() => authRequest(sign, "POST", headers, client, origin, otherSite, true, false));
});

test("a second login, wrong address, wrong token or unrelated message never signs", async () => {
  const account = fresh();
  const page = { url: () => origin + "/auth/login" } as Page;
  const email = "buyer-" + Date.now() + "@example.test";
  const first = { method: "email", email };
  const exchange = loginExchange(page, origin, { holds: true, signsIn: true } as TestnetWallet, email);
  const auth = async () => ({ walletAddress: account.address, token: "local-only" });
  await assert.rejects(exchange.exchange(complete, first, auth));
  await assert.rejects(exchange.exchange(initiate, { ...first, email: "wrong" }, auth));
  await exchange.exchange(initiate, first, auth);
  await assert.rejects(exchange.exchange(initiate, first, auth));
  await exchange.exchange(complete, { ...first, code: String(100000) }, auth);
  const challenge = { message: "Decentraland Login\nEphemeral address: " + fresh().address.toLowerCase() +
    "\nExpiration: " + new Date(Date.now() + 30 * 86400000).toISOString(),
    kind: "message", token: "local-only", from: account.address, chainId: 1 };
  let signs = 0;
  const sign = () => { signs++; return account.signMessage({ message: challenge.message }); };
  for (const wrong of [{ token: "old" }, { message: "something else" }, { from: fresh().address }, { chainId: 137 }])
    await assert.rejects(exchange.challenge({ ...challenge, ...wrong }, sign));
  assert.equal(signs, 0);
  await exchange.challenge(challenge, sign);
  await assert.rejects(exchange.challenge(challenge, sign));
  assert.equal(signs, 1);
});

test("the paid and local email judges agree and the two real calls still pass the browser gate", async () => {
  const t = { ...terms(fresh().address, fresh().address), id: "UC-01i" };
  for (const step of [0, 1]) {
    const action = step ? "buy" : "store";
    const data = await exactCall(t, action, "0x");
    const typed = envelope(t, step ? "store" : "mana", data, false);
    const body = { kind: "typedData", from: t.account, token: "local", chainId: 80002, typedData: typed };
    const decide = (value: Record<string, unknown>) => emailIntent(t.account, t.collection, step, value, "local");
    await judge(t, action, body, "local");
    await browserIntent(t, step, await decide(body));
    for (const wrong of [{ from: fresh().address }, { token: "stale" }, { chainId: 1 }, { chainId: 11155111 },
      { typedData: { ...typed, types: { MetaTransaction: typed.types.MetaTransaction.map((field, i) =>
        i === 0 ? { ...field, type: "uint128" } : field) } } },
      { typedData: { ...typed, domain: { ...typed.domain, verifyingContract: fresh().address } } },
      ...[{ nonce: "1" }, { from: fresh().address }, { ["functionSignature"]: "0x" }].map(patch =>
        ({ typedData: { ...typed, message: { ...typed.message, ...patch } } }))]) {
      await assert.rejects(judge(t, action, { ...body, ...wrong }, "local"));
      await assert.rejects(decide({ ...body, ...wrong }));
    }
    await assert.rejects(emailIntent(t.account, t.collection, 1 - step, body, "local"));
    await assert.rejects(emailIntent(t.account, t.collection, 2, body, "local"));
  }
});

test("the balance is required before payment and must be zero if shown afterwards", () => {
  assert.ok(shownBalance(["MANA balance: 1"], 1));
  assert.ok(shownBalance(["My MANA Balance: 0"], 0));
  assert.equal(shownBalance([], 0), false);
  assert.throws(() => shownBalance([], 1));
  for (const bad of ["MANA balance: 1", "MANA balance: —", "MANA balance: 0.1"])
    assert.throws(() => shownBalance([bad], 0));
});

test("the Sites signer must be disabled and cannot redirect the probe", async t => {
  let status = 503;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/internal/thirdweb-sign");
    assert.equal(req.method, "POST");
    res.writeHead(status, { location: "/next" }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const bound = server.address();
  assert.ok(bound && typeof bound !== "string");
  await serverLock(bound.port);
  for (status of [200, 307, 401, 500]) await assert.rejects(serverLock(bound.port));
});

async function withGateway(run: (port: number, reads: LocalReads, ca: Buffer, replaceNode: () => void) => Promise<void>, items: 1 | 2 = 1) {
  const life = new Lifetime();
  const root = mkdtempSync(resolve(tmpdir(), "lane-"));
  let issuedPort = 0;
  const buyer = fresh(), collection = fresh().address;
  const reads: LocalReads = { store: { root, buyer, collection, items } as Store, pictures: 0, refused: 0, signedIn: true };
  let replaced = false;
  const lookup = (net: keyof typeof pins) => async (method: string) => {
    const { block, chain, hash } = pins[net];
    if (method === "web3_clientVersion") return "anvil/test";
    if (method === "eth_chainId") return hex(replaced ? 137 : chain);
    return { number: hex(block), hash };
  };
  try {
    await life.run(async () => {
      const rpc = await endpoint(life, { amoy: lookup("amoy"), sepolia: lookup("sepolia") });
      const port = await gateway(life, root, rpc, 0, undefined, "test", undefined, reads);
      issuedPort = port;
      await run(port, reads, laneCertificate(reads.store, port), () => { replaced = true; });
    });
  } finally {
    assert.throws(() => laneCertificate(reads.store, issuedPort));
    rmSync(root, { force: true, recursive: true });
  }
}

function call(port: number, ca: Buffer, path: string, value?: unknown) {
  return new Promise<string>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, ca, path, agent: false, method: value ? "POST" : "GET" }, res => {
      let body = "";
      res.setEncoding("latin1").on("data", chunk => body += chunk).on("error", reject)
        .on("end", () => res.statusCode === 200 ? resolve(body) : reject(Error("unexpected status")));
    });
    req.on("error", reject).end(value && JSON.stringify(value));
  });
}

test("only the original certificate and port serve the two pinned chains", async () => {
  await withGateway(async (port, { store }, ca, replaceNode) => {
    const url = "https://127.0.0.1:" + port;
    for (const net of ["amoy", "sepolia"] as const) {
      await throughSite(url, port, ca, net);
      await assert.rejects(throughSite(url, port, Buffer.alloc(0), net));
    }
    replaceNode();
    await assert.rejects(throughSite(url, port, ca, "amoy"));
    assert.throws(() => laneCertificate({ ...store }, port));
    assert.throws(() => laneCertificate(store, port + 1));
    writeFileSync(resolve(store.root, "cert"), "replaced");
    assert.throws(() => laneCertificate(store, port));
  });
});

const balance = (address: Hex) => encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [address] });
const message = (address: Hex) => ({ id: 1, method: "eth_call", jsonrpc: "2.0",
  params: [{ to: polygonMana, data: balance(address) }, "latest"] });

test("each wallet page gets a local refusal only for its own Polygon MANA balance", async () => {
  const sites = "https://127.0.0.1:4123", url = sites + "/rpc/polygon";
  const a = fresh().address, b = fresh().address;
  for (const [owner, other] of [[a, b], [b, a]] as const) {
    const frame = {}, page = { mainFrame: () => frame, url: () => sites + "/shop" } as Page;
    const ask = (body: unknown, change = {}, signed = true) => walletBalance({
      frame: () => frame, method: () => "POST", url: () => url, redirectedFrom: () => null,
      postData: () => JSON.stringify(body), ...change,
    } as Request, page, sites, owner, signed);
    assert.deepEqual(ask(message(owner)), { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Unavailable locally" } });
    const rejected = (request: () => unknown, check: string) => assert.throws(request, e =>
      localFailure(e) === "Unexpected local read (browser balance, " + check + ")");
    rejected(() => ask(message(other)), "account");
    assert.throws(() => ask({ ...message(owner), method: "eth_sendTransaction" }));
    const wrong = message(owner);
    (wrong.params[0] as { to: Hex }).to = other;
    assert.throws(() => ask(wrong));
    rejected(() => ask(message(owner), {}, false), "before login");
    rejected(() => ask({ ...message(owner), id: "private text" }), "id");
    rejected(() => ask({ ...message(owner), extra: "private text" }), "parameters");
    rejected(() => ask(message(owner), { frame: () => ({}) }), "frame");
    rejected(() => ask(message(owner), { redirectedFrom: () => ({}) }), "redirect");
    rejected(() => ask(message(owner), { method: () => "GET" }), "method");
    rejected(() => ask(message(owner), { url: () => url + "?extra" }), "path");
    rejected(() => ask(message(owner), { postData: () => "private text" }), "body");
    rejected(() => ask(message(owner), { postData: () => "x".repeat(2049) }), "size");
    rejected(() => ask(message(owner), { frame: () => { throw Error("private text"); } }), "frame");
    for (const change of [{ frame: () => ({}) }, { url: () => url + "?extra" }, { method: () => "GET" },
      { url: () => otherSite.href }, { redirectedFrom: () => ({}) }]) assert.throws(() => ask(message(owner), change));
  }
});

test("the gateway counts an error for the buyer's balance and serves the one local picture", async () => {
  await withGateway(async (port, reads, ca) => {
    const reply = await call(port, ca, "/rpc/polygon", message(reads.store.buyer.address));
    assert.deepEqual(JSON.parse(reply), { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Unavailable locally" } });
    assert.equal(reads.refused, 1);
    const path = "/lambdas/collections/contents/urn:decentraland:amoy:collections-v2:" +
      reads.store.collection.toLowerCase() + ":0/thumbnail";
    assert.match(await call(port, ca, path), /^GIF89a/);
    assert.equal(reads.pictures, 1);
  });
});

test("the second item has a picture only where the collection has one", async () => {
  const second = (port: number, reads: LocalReads, ca: Buffer, id = "1") => call(port, ca,
    "/lambdas/collections/contents/urn:decentraland:amoy:collections-v2:" + reads.store.collection.toLowerCase() + ":" + id + "/thumbnail");
  await withGateway(async (port, reads, ca) => {
    assert.match(await second(port, reads, ca), /^GIF89a/);
    assert.match(await second(port, reads, ca, "0"), /^GIF89a/);
  }, 2);
  await assert.rejects(withGateway(async (port, reads, ca) => void await second(port, reads, ca)));
  await assert.rejects(withGateway(async (port, reads, ca) => void await second(port, reads, ca, "2"), 2));
});

// Use the Sites helpers without its bundler. Only the unrelated JSX icons are stand-ins.
test("cards and both trade notices request the exact thumbnail served by the gateway", async () => {
  const library = new URL("../../../library/", import.meta.url);
  const hooks = registerHooks({ resolve(id, context, next) {
    if (id === "./catalyst/client" || id === "../site") return next(id + ".ts", context);
    if (id === "../../../foundations/icons/notifications") {
      const icons = readFileSync(new URL(id + ".tsx", context.parentURL), "utf8");
      const source = Array.from(icons.matchAll(/export const (\w+)/g), ([, name]) => "export const " + name + "=null;").join("");
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(id, context);
  } });
  try {
    const { publicThumbnail, publicThumbnailSet } = await import(new URL("web-core/thumbnail.ts", library).href);
    const { notificationImage } = await import(new URL("web-core/notifications/notificationsView.ts", library).href);
    const { notificationMedia } = await import(new URL("ui/apps/sites/chrome/notification-media.ts", library).href);
    await assert.rejects(withGateway(async (port, reads, ca) => {
      const origin = "https://127.0.0.1:" + port;
      Object.assign(globalThis, { window: { location: { origin } } });
      const path = "/lambdas/collections/contents/urn:decentraland:amoy:collections-v2:" +
        reads.store.collection.toLowerCase() + ":0/thumbnail";
      const image = origin + path;
      const check = async (src: string) => {
        const url = new URL(src, origin);
        assert.equal(url.href, image);
        assert.match(await call(port, ca, url.pathname + url.search), /^GIF89a/);
      };
      assert.equal(publicThumbnailSet(path, [320, 640]), undefined);
      await check(publicThumbnail(path, 320));
      for (const type of ["item_sold", "bid_accepted"]) {
        const row = notificationMedia(type, notificationImage({ type, metadata: { image } }));
        assert.deepEqual(row, { image });
        await check(row.image);
      }
      assert.equal(reads.pictures, 3);
      const resized = new URL(publicThumbnail(image, 320));
      assert.equal(resized.href, image + "?width=320");
      await call(port, ca, resized.pathname + resized.search).catch(() => {});
    }), e => localFailure(e) === "Unexpected local read (gateway picture, query)");
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    hooks.deregister();
  }
});

for (const [fault, check] of Object.entries({
  account: "account", token: "token", selector: "selector", method: "RPC method", "signed out": "before login", picture: "path",
})) {
  const source = fault === "picture" ? "gateway picture" : "gateway balance";
  test("the gateway stops the run on a different " + fault, async () => {
    await assert.rejects(withGateway(async (port, reads, ca) => {
      const data = message(reads.store.buyer.address);
      const tx = data.params[0] as { to: Hex; data: Hex };
      if (fault === "account") tx.data = balance(fresh().address);
      if (fault === "token") tx.to = fresh().address;
      if (fault === "selector") tx.data = "0x";
      if (fault === "method") data.method = "eth_sendTransaction";
      if (fault === "signed out") reads.signedIn = false;
      const path = fault === "picture" ? "/lambdas/collections/contents/other/thumbnail" : "/rpc/polygon";
      await call(port, ca, path, data).catch(() => {});
    }), e => localFailure(e) === "Unexpected local read (" + source + ", " + check + ")");
  });
}

test("the browser counts only locally fulfilled sign-in requests separately", t => {
  const local = "https://127.0.0.1:4101";
  let failed = 0;
  const traffic = browserTraffic(local, () => { failed++; });
  const ask = (url: string, method: string, redirect = false) => ({
    url: () => url, method: () => method, redirectedFrom: () => redirect ? {} : null, resourceType: () => "fetch",
  }) as import("playwright-core").Request;
  const records: unknown[][] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { records.push(args); });
  for (const url of [initiate, complete]) {
    for (const method of ["OPTIONS", "POST"]) {
      const req = ask(url, method);
      assert.ok(traffic.inspect(req, true));
      traffic.intercept(req);
      traffic.response(req);
      traffic.fulfilled(req);
    }
  }
  assert.equal(failed, 0);
  for (const req of [ask(initiate, "GET"), ask(complete + "?secret", "POST"), ask(initiate, "POST", true)]) {
    assert.equal(traffic.inspect(req, true), false);
    assert.equal(traffic.inspect(req, true), false);
  }
  assert.equal(traffic.inspect(ask(initiate, "POST"), false), false);
  const pending = ask(complete, "POST");
  assert.ok(traffic.inspect(pending, true));
  assert.equal(failed, 4);
  traffic.finish();
  assert.equal(failed, 5);
  assert.equal(records[0][1], 5);
  assert.deepEqual(records[0].at(-1), { initiateOptions: 1, initiatePost: 1, completeOptions: 1, completePost: 1 });
  assert.doesNotMatch(JSON.stringify(records), /secret|https/);
});

for (const simulated of [true, false]) test("every outside request stops the browser even on failure, email simulation " + simulated, { skip: process.platform !== "darwin" }, async t => {
  const prior = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = otherSite.href;
  t.after(() => {
    if (prior === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prior;
  });
  const records: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { records.push(args.join(" ")); });
  const blocked: string[] = [];
  let outside = 0, sites = "";
  const context = {
    on(event: string, handler: Function) {
      if (event === "serviceworker") handler();
      if (event === "request") handler({ url: () => otherSite.href, method: () => "GET", resourceType: () => "image" });
    },
    async routeWebSocket(_path: string, handler: Function) {
      await handler({ close() { blocked.push("socket"); }, connectToServer() { outside++; } });
    },
    async newPage() { return {}; },
    async route(_path: string, handler: Function) {
      for (const [url, method] of [[otherSite.href, "OPTIONS"], ["https://192.0.2.1/", "GET"],
        [new URL("/event", initiate).href, "POST"], [new URL("/sdk/frame", initiate).href, "GET"]]) {
        await handler({ request: () => ({ url: () => url, method: () => method }),
          async abort() { blocked.push(method); }, async continue() { outside++; } });
      }
      // A write to a local fork, alone or in a batch, isn't an outside request, and it stops the run too.
      const [read, write] = ["eth_chainId", "eth_sendRawTransaction"].map(method => ({ jsonrpc: "2.0", id: 1, method, params: [] }));
      for (const path of ["/rpc/sepolia", "/rpc/amoy"]) for (const body of [write, [read, write]])
        await handler({ request: () => ({ url: () => sites + path, method: () => "POST", postData: () => JSON.stringify(body) }),
          async abort() { blocked.push("write"); }, async continue() { outside++; } });
      throw Error("end of browser probes");
    },
  };
  t.mock.method(chromium, "launch", async (_opts: { args: string[]; env: NodeJS.ProcessEnv }) => {
    assert.ok(_opts.args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
    assert.ok(_opts.args.includes("--no-proxy-server"));
    assert.equal(_opts.env.HTTPS_PROXY, undefined);
    return { on() {}, async close() {}, async newContext(opts: object) {
      assert.deepEqual(opts, { serviceWorkers: "block" });
      return context;
    } };
  });
  await withGateway(async (port, reads) => {
    const life = new Lifetime();
    const failures: Error[] = [];
    sites = "https://127.0.0.1:" + port;
    await life.run(async () => {
      life.abort = error => { failures.push(error); };
      await assert.rejects(visit(life, reads.store, port, () => {}, simulated ? { reads } as ReturnType<typeof emailSession> : undefined),
        /end of browser probes/);
    });
    assert.equal(failures.length, 11);
    for (const fork of ["Ethereum", "Amoy"]) assert.equal(failures.filter(e => e.message === "Write to the local " + fork + " fork").length, 2);
    assert.ok(records.some(line => line.includes("Outside browser attempts 7")));
    assert.ok(records.every(line => !line.includes(otherSite.hostname)));
    assert.deepEqual(blocked, ["socket", "OPTIONS", "GET", "POST", "GET", ...Array(4).fill("write")]);
    assert.equal(outside, 0);
  });
});
