import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { requestPayload, signedHeaders, type AuthLink } from "./signed.mts";

// A throwaway key with no funds anywhere, used only to check signatures.
const KEY = `0x${"11".repeat(32)}` as const;

describe("requestPayload", () => {
  it("lowercases the method and path only, as v6 does", () => {
    assert.equal(requestPayload("POST", "/Credits/X", "1", '{"A":1}'), 'post:/credits/x:1:{"A":1}');
  });
});

describe("signedHeaders", () => {
  it("chains the wallet to an ephemeral key that signs this request", async () => {
    const now = 1_760_000_000_000;
    const h = await signedHeaders(KEY, "post", "/credits/topup/mock-card", now);
    const chain = [0, 1, 2].map((i) => JSON.parse(h[`x-identity-auth-chain-${i}`]!) as AuthLink);
    const wallet = privateKeyToAccount(KEY).address.toLowerCase();
    assert.deepEqual(chain.map((l) => l.type), ["SIGNER", "ECDSA_EPHEMERAL", "ECDSA_SIGNED_ENTITY"]);
    assert.equal(chain[0]!.payload, wallet);
    assert.equal((await recoverMessageAddress({ message: chain[1]!.payload, signature: chain[1]!.signature as `0x${string}` })).toLowerCase(), wallet);
    const ephemeral = chain[1]!.payload.match(/Ephemeral address: (0x[0-9a-f]{40})/)![1];
    assert.equal(chain[2]!.payload, requestPayload("post", "/credits/topup/mock-card", String(now), "{}"));
    assert.equal((await recoverMessageAddress({ message: chain[2]!.payload, signature: chain[2]!.signature as `0x${string}` })).toLowerCase(), ephemeral);
    assert.equal(h["x-identity-timestamp"], String(now));
    assert.match(chain[1]!.payload, new RegExp(`Expiration: ${new Date(now + 5 * 60_000).toISOString()}`));
  });

  it("signs what it says about itself", async () => {
    const h = await signedHeaders(KEY, "post", "/v1/trades", 1, { signer: "x", intent: "y" });
    assert.equal(h["x-identity-metadata"], '{"signer":"x","intent":"y"}');
    assert.equal((JSON.parse(h["x-identity-auth-chain-2"]!) as AuthLink).payload, 'post:/v1/trades:1:{"signer":"x","intent":"y"}');
  });
  it("never puts the key in a header", async () => {
    const h = await signedHeaders(KEY, "post", "/x");
    assert.ok(!JSON.stringify(h).includes(KEY.slice(2)));
  });
});

describe("B's item notification", () => {
  const origin = "https://shop.example";
  const contract = "0x" + "ab".repeat(20);
  const item = { contract, itemId: "0" };
  const buyer = privateKeyToAccount(KEY).address;
  it("refuses a missing or invalid item, a different wallet or a different site before sending", async t => {
    const { clearItemNotice } = await import("./signed.mts");
    const calls = t.mock.method(globalThis, "fetch", async () => Response.json({ unsubscribed: 0 }));
    for (const invalid of [undefined, {}, { contract }, { itemId: "0" }, { contract: "", itemId: "0" },
      { contract, itemId: "" }, { contract, itemId: "0&itemId=2" }, { contract, itemId: null }])
      await assert.rejects(clearItemNotice(origin, origin, buyer, KEY, invalid as never), /item/);
    await assert.rejects(clearItemNotice(origin, origin, contract as typeof buyer, KEY, item), /wallet/);
    await assert.rejects(clearItemNotice("https://other.example", origin, buyer, KEY, item), /site/);
    assert.equal(calls.mock.callCount(), 0);
  });

  it("sends a single scoped DELETE with B's signature and accepts an already cleared item", async t => {
    const { clearItemNotice } = await import("./signed.mts");
    let count = 0;
    const calls = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(String(url), origin + "/shop-api/v1/notify-requests?contractAddress=" + contract + "&itemId=0");
      assert.equal(init.method, "DELETE");
      assert.equal(init.redirect, "error");
      const headers = new Headers(init.headers);
      const link = (i: number) => JSON.parse(headers.get("x-identity-auth-chain-" + i)!) as AuthLink;
      assert.equal(link(0).payload, buyer.toLowerCase());
      const metadata = headers.get("x-identity-metadata")!;
      assert.deepEqual(JSON.parse(metadata), { origin, contractAddress: contract, itemId: "0" });
      assert.equal(link(2).payload, requestPayload("delete", "/shop-api/v1/notify-requests", headers.get("x-identity-timestamp")!, metadata));
      return Response.json({ unsubscribed: count });
    });
    for (count of [1, 0]) assert.equal(await clearItemNotice(origin, origin, buyer, KEY, item), count);
    count = 2;
    await assert.rejects(clearItemNotice(origin, origin, buyer, KEY, item));
    assert.equal(calls.mock.callCount(), 3);
  });

  it("clears the same item on both sides of a failed request and requires the form after reload", async t => {
    const { CASES } = await import("./cases.mts");
    const { OFF_SALE } = await import("./creator.mts");
    const events: string[] = [];
    const notes: string[] = [];
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
      { contractAddress: contract, itemId: "0", name: OFF_SALE, available: 2 },
    ] }));
    const page = { addInitScript: async () => {}, goto: async () => { events.push("open"); },
      reload: async () => { events.push("reload"); },
      getByTestId: (name: string) => ({
        waitFor: async () => { events.push(name); throw new Error("no form"); },
      }),
    };
    const steps = CASES.find(s => s.id === "UC-05f")!.steps({ gas: true, sites: origin, a: { address: contract }, b: { page },
      clearNotify: async (target: typeof item) => {
        assert.equal(target.contract, contract);
        assert.equal(target.itemId, "0");
        events.push("clear");
        return 1;
      },
    } as never);
    const tools = { note: (note: string) => notes.push(note) } as never;
    await steps[1]!.run(tools);
    await assert.rejects(steps.find(step => step.actor === "B" && step.part === "when")!.run(tools), /no form/);
    await steps.find(step => step.actor === "B" && step.always)!.run(tools);
    assert.deepEqual(events, ["open", "clear", "reload", "notify", "clear"]);
    assert.match(notes.join(" "), /cleared/i);
  });
});
