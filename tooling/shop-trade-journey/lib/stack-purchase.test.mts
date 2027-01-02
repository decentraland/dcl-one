import test from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { toHex } from "viem";
import { contracts, envelope, exactCall } from "./amoy-intent.mts";
import { browserIntent, terms } from "./stack-send.mts";
import type { Page } from "playwright-core";
import { captureMask, localPicture, loginPictures } from "./stack-purchase.mts";
import { readsFor } from "../uc-01h-reads.mts";
import { validate } from "./stack-cache.mts";
import { anvilArgs } from "./stack-forks.mts";
import { profile } from "./stack-life.mts";
import { nothingElse, type Context } from "./scenarios.mts";
import type { StepTools } from "./evidence.mts";

const fresh = () => privateKeyToAccount(generatePrivateKey()).address;

test("the browser cannot reach the Shop's private RPC ports", { skip: process.platform !== "darwin" }, () => {
  const page = profile(4101), shop = profile(4102, [4103, 4104]);
  for (const p of [4102, 4103, 4104]) {
    assert.ok(shop.includes("localhost:" + p));
    assert.ok(!page.includes("localhost:" + p));
  }
});

test("the browser adds only the venue checks and the next pending block on Amoy", () => {
  const prior = new Set(readsFor("amoy", true).map(x => JSON.stringify(x)));
  const extra = readsFor("amoy", true, true).filter(x => !prior.delete(JSON.stringify(x)));
  assert.equal(prior.size, 0);
  assert.equal(extra.length, 9);
  for (const row of extra) validate("amoy", row);
  assert.deepEqual(readsFor("sepolia", true, true), readsFor("sepolia"));
});

test("only the purchase fork finalizes every mined block", () => {
  for (const network of ["amoy", "sepolia"] as const) for (const buying of [false, true]) {
    const args = anvilArgs(network, "http://127.0.0.1:4123", "local", buying);
    assert.equal(args.includes("--slots-in-an-epoch"), buying && network === "amoy");
  }
});

test("the wallet checks the exact buyer, domain, nonce, item and permission before signing", async () => {
  const t = terms(fresh(), fresh());
  for (const step of [0, 1]) {
    const data = await exactCall(t, step ? "buy" : "store", "0x");
    const typed = envelope(t, step ? "store" : "mana", data, true);
    const ask = (body: unknown, from = t.account) => browserIntent(t, step, [from, JSON.stringify(body)]);
    await ask(typed);
    await assert.rejects(ask(typed, fresh()));
    for (const domain of [{ salt: toHex(1, { size: 32 }) }, { chainId: 80002 }, { verifyingContract: contracts(t)[step ? "mana" : "store"] }])
      await assert.rejects(ask({ ...typed, domain: { ...typed.domain, ...domain } }));
    for (const message of [{ from: fresh() }, { nonce: "1" }, { ["functionSignature"]: "0x" }])
      await assert.rejects(ask({ ...typed, message: { ...typed.message, ...message } }));
    await assert.rejects(ask({ ...typed, types: {} }));
    await assert.rejects(browserIntent(t, 1 - step, [t.account, JSON.stringify(typed)]));
  }
});

test("the masks cover long and shortened wallet identifiers", () => {
  const account = fresh();
  assert.ok(captureMask.test(account));
  assert.ok(captureMask.test(account.slice(0, 6) + "…" + account.slice(-4)));
  assert.ok(!captureMask.test("1 MANA"));
});

test("a notice at the end of the full quiet period fails the real inbox check", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = { name: "A", key: generatePrivateKey() }, b = { name: "B", key: generatePrivateKey() };
  const c = { a, b, sites: "https://127.0.0.1:4321", known: new Set<string>() } as Context;
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.ok(new Headers(init.headers).get("x-identity-auth-chain-2"));
    return Response.json({ notifications: ++reads === 2 ? [{ id: "late", type: "item_sold", metadata: {} }] : [] });
  });
  const promise = nothingElse(c).run({ wait: (_: string, read: () => unknown) => read() } as unknown as StepTools);
  const late = assert.rejects(promise, /item_sold/);
  t.mock.timers.tick(29_999);
  // Let a premature timeout finish signing both reads before checking the count.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reads, 0);
  t.mock.timers.tick(1);
  await late;
  assert.equal(reads, 2);
});

test("the simulated buyer skips transient prompts and still needs the masked Shop picture", async () => {
  const sites = "https://127.0.0.1:4123";
  const notes: string[] = [], limits: (number | undefined)[] = [];
  const page = {
    url: () => sites + "/shop",
    getByText: (match: RegExp) => match.test("000000") || match.test(fresh()),
    locator: () => true,
    async screenshot(options: { timeout?: number; mask: boolean[] }) {
      limits.push(options.timeout);
      assert.deepEqual(options.mask, [true, true, true]);
      throw Error("unavailable");
    },
  } as unknown as Page;
  const login = loginPictures(async () => { await localPicture(page, sites, true, note => notes.push(note)); });
  await login.shot("Before pressing Sign in");
  await login.shot("Continue");
  await login.screen();
  assert.deepEqual(notes, ["A sign-in picture couldn't be taken"]);
  await assert.rejects(localPicture(page, sites, true), /unavailable/);
  assert.deepEqual(limits, [1500, undefined]);
});
