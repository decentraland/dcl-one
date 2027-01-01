import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openShop, EmailFirstPage } from "./actor.mts";
import { safeShopPage } from "./evidence.mts";
import { protectEmail, emailDiagnostics } from "./email-gate.mts";
import { SEPOLIA } from "./places.mts";
import { testnetWallet } from "./wallet.mts";

const origin = "https://shop.example";
const overview = origin + "/shop/overview";
const catalog = origin + "/shop-api/v3/catalog/items";
const peer = "https://peer.decentraland.zone/lambdas/collections/contents/" + "a".repeat(64) + "/thumbnail";
const mainnet = "https://ethereum-rpc.publicnode.com/";
const read = { method: "eth_getBalance", jsonrpc: "2.0", params: [], id: 1 };

async function setup(dry = true, login = false) {
  const frame = {};
  const cut: string[] = [], sent: string[] = [], stopped: string[] = [];
  let handle!: (route: unknown) => Promise<void>;
  const context = { route: async (_: string, handler: typeof handle) => { handle = handler; } };
  let top = overview;
  const page = { mainFrame: () => frame, url: () => top };
  const diagnostics = emailDiagnostics();
  const wallet = testnetWallet({ chainId: SEPOLIA.chain.id, address: SEPOLIA.mana, holds: dry || login });
  await protectEmail(context as never, page as never, origin, wallet, cut, {
    caseId: login ? "login" : "UC-43h", login: login ? "test@example.com" : undefined, dry,
    chain: {} as never, mainnets: async () => { throw new Error(); }, nonce: 0, pending: async () => 0, budget: 0n, rpc: "", diagnostics,
  });
  const visit = async (url: string, method = "GET", body?: unknown, type = "fetch", status = 200, child = false) =>
    handle({
      request: () => ({ url: () => url, method: () => method, frame: () => child ? { parentFrame: () => frame } : frame,
        resourceType: () => type, isNavigationRequest: () => type === "document", postData: () => JSON.stringify(body) }),
      fetch: async (o: { maxRedirects: number }) => {
        assert.equal(o.maxRedirects, 0);
        sent.push(url);
        return { status: () => status, ok: () => status === 200 };
      },
      abort: async () => { stopped.push(url); }, fulfill: async () => {},
    });
  return { cut, diagnostics, sent, stopped, visit, go: (where: string) => { top = where; } };
}

test("login and case open the overview directly and still refuse the 301 and 308", async () => {
  for (const login of [false, true]) {
    const h = await setup(true, login);
    h.go("about:blank");
    const page = {
      goto: async (url: string) => { await h.visit(url, "GET", undefined, "document"); h.go(url); return { ok: () => true }; },
      url: () => overview,
    };
    await openShop({ page, cut: h.cut } as never, origin, true);
    assert.deepEqual(h.sent, [overview]);
    assert.deepEqual(h.cut, []);
    for (const [path, status] of [["/shop", 301], ["/shop/", 308], ["/shop/overview", 308]] as const) {
      const bad = await setup(true, login);
      await bad.visit(origin + path, "GET", undefined, "document", status);
      assert.equal(bad.cut.length, 1);
      assert.deepEqual(bad.stopped, [origin + path]);
      assert.deepEqual(bad.sent, [origin + path]);
    }
    await assert.rejects(openShop({ page: { goto: async () => { throw new Error("private"); } } } as never, origin, true),
      e => e instanceof EmailFirstPage && e.message === "email-first-page-refused");
  }
});

test("both modes abort reads without blocking the next Shop read and only dry runs record them", async () => {
  for (const dry of [true, false]) for (const login of [false, true]) {
    const h = await setup(dry, login);
    await h.visit("https://other.example/private-marker?secret");
    await h.visit(origin + "/internal/session", "HEAD");
    await h.visit(mainnet, "POST", read);
    await h.visit("https://rpc.decentraland.org/polygon", "POST", [read, read]);
    await h.visit("https://rpc.decentraland.org/mainnet", "POST", { ...read, method: "eth_chainId" });
    await h.visit(catalog);
    assert.deepEqual(h.sent, [catalog]);
    assert.equal(h.stopped.length, 5);
    assert.equal(h.diagnostics.refused.length, dry ? 5 : 0);
    assert.ok(!JSON.stringify(h.diagnostics).includes("private-marker"));
    assert.deepEqual(h.cut, []);
  }
});

test("only exact Shop reads and peer thumbnail images go through", async () => {
  const h = await setup();
  const paths = ["/v1/tiles", "/lambdas/profile/" + SEPOLIA.mana, "/shop-api/v1/users/" + SEPOLIA.mana + "/credits",
    "/shop-api/v1/reported-tokens/1/" + SEPOLIA.mana + "/4", "/shop-api/v1/picks/stats", "/shop-api/v1/campaigns/active",
    "/shop-api/v1/trades-mirror", "/shop-api/v1/outfits", "/shop-api/v3/catalog/related?first=10"];
  for (const path of paths) await h.visit(origin + path);
  await h.visit(peer, "GET", undefined, "image");
  await h.visit(peer);
  for (const bad of [peer + "?next", peer + "/extra", peer.replace("peer.", "other."), peer.replace("/thumbnail", "/full")])
    await h.visit(bad, "GET", undefined, "image");
  await h.visit(catalog + "/other");
  await h.visit(catalog.replace(origin, "https://other.example"));
  assert.deepEqual(h.sent, [...paths.map(path => origin + path), peer]);
  assert.equal(h.stopped.length, 7);
  assert.deepEqual(h.cut, []);
});

test("a refusal still stops other POSTs, sends, frames, navigations and wallet requests", async () => {
  for (const dry of [true, false]) for (const [url, method, body, type, child] of [
    [origin + "/unknown", "POST", {}], ["https://metrics.example/events", "POST", {}],
    [mainnet, "POST", [read, { ...read, method: "eth_sendRawTransaction" }]],
    [mainnet, "POST", { ...read, method: "personal_sign" }], [mainnet, "POST", { ...read, method: "eth_unknown" }],
    [mainnet + "other", "POST", read], ["https://other.example/", "POST", read],
    [origin + "/unknown", "GET", undefined, "document"], [catalog, "GET", undefined, "fetch", true],
    ["https://embedded-wallet.thirdweb.com/unknown", "GET"], [origin + "/internal/thirdweb-sign", "HEAD"],
  ] as const) {
    const h = await setup(dry);
    await h.visit(url, method, body, type, undefined, child);
    await h.visit(catalog);
    assert.deepEqual(h.sent, []);
    assert.equal(h.cut.length, 2, url);
  }
});

test("the Shop's direct preview frames are aborted without loading it", async () => {
  const preview = origin + "/avatar-preview/?mode=wearable";
  const fallback = "https://wearable-preview.decentraland.zone/?contract=0x1&item=0";
  for (const dry of [true, false]) for (const preview of [origin + "/avatar-preview/?mode=wearable", fallback]) {
    const h = await setup(dry);
    await h.visit(preview, "GET", undefined, "document", 200, true);
    assert.deepEqual(h.stopped, [preview]);
    assert.deepEqual(h.cut, []);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.diagnostics.aborted, dry ? ["avatar-preview"] : []);
  }
  for (const [url, top, child, method, type] of [
    [fallback, overview, false], [fallback, origin + "/auth/login", true], [fallback, overview, true, "POST"], [fallback, overview, true, "GET", "fetch"],
    [fallback.replace("https", "http"), overview, true], [fallback.replace("zone/", "zone.other.example/"), overview, true],
    [preview, overview, false], [preview.replace(origin, "https://other.example"), overview, true],
    [preview, origin + "/auth/login", true], [preview, "https://other.example/shop", true],
    [preview + "x", overview, true, "POST"], [preview, overview, true, "GET", "fetch"],
    [preview.replace("preview/", "preview/other"), overview, true],
  ] as const) {
    const h = await setup();
    h.go(top);
    await h.visit(url, method ?? "GET", undefined, type ?? "document", 200, child);
    assert.deepEqual(h.sent, []);
    assert.equal(h.cut.length, 1);
  }
});

test("only an empty email input can appear in Shop pictures", async () => {
  const visible = (value: string, text = "", login = false, path = "/shop/overview") => safeShopPage({
    url: () => origin + path,
    evaluate: (fn: () => boolean) => {
      const document = { body: { innerText: text }, querySelector: (css: string) => login || css.includes("input[type=email]"),
        querySelectorAll: () => [{ type: "email", value }] };
      return runInNewContext("(" + fn.toString() + ")()", { document });
    },
  } as never, origin);
  assert.equal(await visible(""), true);
  assert.equal(await visible("test@example.com"), false);
  assert.equal(await visible("partial"), false);
  assert.equal(await visible("", "test@example.com"), false);
  assert.equal(await visible("", "", true), false);
  assert.equal(await visible("", "", false, "/auth/login"), false);
});
