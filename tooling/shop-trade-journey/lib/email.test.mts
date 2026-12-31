import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { hexToString, type Hex } from "viem";
import { askedOfWallet, inTurn, losesSigner, mailFor, signedBySite, signsByEmail } from "./email.mts";
import { maskAddresses } from "./report.mts";
import { testnetWallet, type TestnetWallet } from "./wallet.mts";

const SITE = "https://testnet.example.com";
const [ME, OTHER] = [`0x${"ab".repeat(20)}`, `0x${"cd".repeat(20)}`] as [Hex, Hex];
const SIGNED = `0x${"12".repeat(65)}` as Hex;
const LOGIN = "Decentraland Login\nEphemeral address: 0x01\nExpiration: 2027-01-01T00:00:00.000Z";
const TRADE = { domain: { name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: OTHER, salt: `0x${(80002).toString(16).padStart(64, "0")}` }, types: { Trade: [{ name: "signer", type: "address" }] }, primaryType: "Trade", message: { signer: ME } };
type Asked = Record<string, unknown>;
const message = (text: string, from = ME): Asked => ({ kind: "message", token: "t", from, message: text });
const typed = (data: object = TRADE, chainId = 80002): Asked => ({ kind: "typedData", token: "t", from: ME, typedData: data, chainId });

/** A window whose page asks the site, or the service, to sign. `reached`: how many of those the site itself got. */
async function opened(wallet: TestnetWallet, site: { status: number; body: object } | null = { status: 200, body: { signature: SIGNED } }) {
  type Route = { matches: (url: URL) => boolean; handler: (r: object) => Promise<void> };
  const routes: Route[] = [];
  const cut: string[] = [];
  let reached = 0;
  await signsByEmail({ route: async (matches: Route["matches"], handler: Route["handler"]) => void routes.push({ matches, handler }) } as unknown as Pick<BrowserContext, "route">, wallet, cut);
  type End = { status: number; body?: unknown } | { status: "sent" | "cut off" };
  const post = async (url: string, body: Asked, method = "POST"): Promise<End> => {
    let end: End = { status: "sent" };
    const real = { ok: () => site!.status < 400, status: () => site!.status, json: async () => site!.body };
    const route = {
      request: () => ({ method: () => method, url: () => url, postDataJSON: () => body }),
      fetch: async () => { if (!site) throw new Error("connect ECONNREFUSED\n  - cookie: a session"); return (reached++, real); }, fallback: async () => {}, abort: async () => void (end = { status: "cut off" }),
      fulfill: async (a: { response?: typeof real; status?: number; json?: unknown }) => void (end = a.response ? { status: a.response.status(), body: site!.body } : { status: a.status!, body: a.json }),
    };
    for (const { matches, handler } of routes) if (matches(new URL(url))) await handler(route);
    return end;
  };
  return { cut, reached: () => reached, asks: (body: Asked, method?: string) => post(`${SITE}/internal/thirdweb-sign`, body, method), service: (path: string, method?: string) => post(`https://embedded-wallet.thirdweb.com${path}`, {}, method) };
}
const byEmail = (o: { address?: Hex; holds?: boolean } = {}) => testnetWallet({ address: ME, holds: true, ...o });

describe("what the page of an account by email asks the site to sign", () => {
  it("is what a wallet would be asked", () => {
    const { method, params } = askedOfWallet(message("hello"));
    assert.deepEqual([method, hexToString(params[0] as Hex), params[1]], ["personal_sign", "hello", ME]);
    const data = askedOfWallet(typed());
    assert.deepEqual([data.method, data.params[0], JSON.parse(data.params[1] as string)], ["eth_signTypedData_v4", ME, TRADE]);
  });
  it("is refused for a chain that isn't the data's own", () => {
    assert.throws(() => askedOfWallet(typed(TRADE, 137)), /of chain 80002 for chain 137/);
    assert.throws(() => askedOfWallet({ ...typed(), chainId: undefined }), /for chain undefined/);
  });
  it("is refused when it is neither a message nor typed data", () => {
    for (const body of [null, {}, { ...message("x"), from: 1 }, { ...message("x"), message: 1 }, { ...typed(), typedData: null }, { kind: "transaction", from: ME }]) assert.throws(() => askedOfWallet(body as never), /isn't a message or typed data/);
  });
});

describe("a signature of an account by email", () => {
  it("is made by the site once its sign-in is waited for, and the page gets the site's answer", async () => {
    const wallet = byEmail();
    wallet.signsIn = true;
    const { asks, reached, cut } = await opened(wallet);
    assert.deepEqual(await asks(message(LOGIN)), { status: 200, body: { signature: SIGNED } });
    assert.deepEqual([reached(), cut, wallet.bound], [1, [], []]);
  });
  it("never reaches the site when its step expects nothing of the kind", async () => {
    const wallet = byEmail({ holds: false });
    wallet.allows = () => {
      throw new Error("not expected");
    };
    const { asks, reached } = await opened(wallet);
    for (const body of [message(LOGIN), message("hello"), typed()]) assert.equal((await asks(body)).status, 403);
    assert.equal(reached(), 0);
  });
  it("never reaches the site when it could cost something and the run sends nothing", async () => {
    const wallet = byEmail();
    const { asks, reached } = await opened(wallet);
    assert.equal((await asks(typed())).status, 403);
    assert.deepEqual([reached(), wallet.bound, wallet.wanted.length], [0, [], 1]);
  });
  it("holds the offer for both senders when the email session changes", async () => {
    const wallet = byEmail();
    const { asks, reached } = await opened(wallet);
    for (const from of [ME, OTHER]) assert.equal((await asks({ ...typed(), from })).status, 403);
    assert.equal(reached(), 0);
    assert.deepEqual(wallet.bound, []);
    assert.deepEqual(wallet.sent, []);
  });
  it("never reaches the site for another account", async () => {
    const wallet = byEmail();
    wallet.signsIn = true;
    const { asks, reached } = await opened(wallet);
    assert.equal((await asks(message(LOGIN, OTHER))).status, 403);
    assert.equal(reached(), 0);
  });
  it("tells of one that nobody can read", async () => {
    const { asks, reached, cut } = await opened(byEmail());
    assert.equal((await asks(typed(TRADE, 137))).status, 403);
    assert.equal(reached(), 0);
    assert.deepEqual(cut, ["email-request-refused"]);
  });
  it("lets the page have the site's own failure", async () => {
    const wallet = byEmail();
    wallet.signsIn = true;
    const { asks } = await opened(wallet, { status: 502, body: { error: "the service is down" } });
    assert.deepEqual(await asks(message(LOGIN)), { status: 502, body: { error: "the service is down" } });
  });
  it("tells of a site that can't be reached, and not of what it was sent", async () => {
    const wallet = byEmail();
    wallet.signsIn = true;
    const { asks, cut } = await opened(wallet, null);
    assert.equal((await asks(message(LOGIN))).status, 403);
    assert.deepEqual(cut, ["email-signer-unavailable"]);
  });
  it("is never asked of the service without the site", async () => {
    const { service, cut } = await opened(byEmail());
    assert.equal((await service("/api/v1/enclave-wallet/sign-transaction")).status, "cut off");
    assert.equal((await service("/api/2024-05-05/login/email")).status, "sent");
    assert.equal((await service("/api/v1/enclave-wallet/sign-transaction", "OPTIONS")).status, "sent");
    assert.equal((await service("/v1/transactions")).status, "cut off");
    assert.deepEqual(cut, ["email-service-refused", "email-service-refused"]);
  });
});

describe("the wallet of an account by email", () => {
  it("is that of the account that signs in, and of no other from then on", async () => {
    const wallet = testnetWallet({ holds: true });
    wallet.signsIn = true;
    const { asks, reached } = await opened(wallet);
    await asks(message(LOGIN));
    assert.equal(wallet.address, ME);
    wallet.signsIn = true;
    await asks(message(LOGIN, OTHER));
    assert.deepEqual([wallet.address, reached()], [ME, 1]);
  });
  it("sends no transaction by itself", async () => {
    const wallet = byEmail({ holds: false });
    await assert.rejects(wallet.request({ method: "eth_sendTransaction", params: [{ from: ME, to: OTHER, data: "0x", chainId: "0x13882" }] }), /refused/);
    assert.deepEqual(wallet.sent, []);
  });
});

describe("an account by email whose browser loses what signs for it", () => {
  it("keeps the rest of what the browser has, and the site signs nothing for it any more", async (t) => {
    const kept = new Map([["dcl:auth:thirdweb:v1", JSON.stringify({ token: "a-token" })], ["the session", "still here"]]);
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => kept.delete(k) } });
    t.after(() => (had ? Object.defineProperty(globalThis, "localStorage", had) : Reflect.deleteProperty(globalThis, "localStorage")));
    const asked: unknown[] = [];
    const page = { url: () => "https://shop.example/shop", evaluate: async (f: (x: unknown) => unknown, x: unknown) => f(x), context: () => ({ request: { post: async (...a: unknown[]) => { asked.push(a); return { ok: () => false, status: () => 403, json: async () => ({}) }; } } }) } as unknown as Page;
    const signs = () => signedBySite(page, `0x${"aa".repeat(20)}`, { domain: {}, types: {}, primaryType: "Trade", message: {} }, 80002);
    await assert.rejects(signs(), /answered 403/);
    assert.equal(asked.length, 1);
    await losesSigner(page);
    assert.deepEqual([...kept.keys()], ["the session"]);
    await assert.rejects(signs(), /isn't signed in by email/);
    assert.equal(asked.length, 1);
  });
});

describe("the address that codes are mailed to", () => {
  it("is the inbox's with the account's tag, and no report shows it", () => {
    const { address } = mailFor({ address: "tests@example.com", host: "mail.example.com", user: "u", password: "p" }, "buyer");
    assert.equal(address, "tests+buyer@example.com");
    assert.equal(maskAddresses(`sent to ${address}, please`), "sent to <email>, please");
  });
  it("gets one code at a time, also after one that failed, and another address doesn't wait", async () => {
    const went: string[] = [];
    let fails!: (e: Error) => void;
    const first = inTurn("a@example.com", () => new Promise<void>((_, reject) => { went.push("first"); fails = reject; }));
    const second = inTurn("a@example.com", async () => void went.push("second"));
    await inTurn("b@example.com", async () => void went.push("another's"));
    assert.deepEqual(went, ["first", "another's"]);
    fails(new Error("no code came"));
    await assert.rejects(first, /no code came/);
    await second;
    assert.deepEqual(went, ["first", "another's", "second"]);
  });
});
