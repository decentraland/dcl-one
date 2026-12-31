import assert from "node:assert/strict";
import { test } from "node:test";
import { AMOY } from "./places.mts";
import { linksToItem, type Notice } from "./notifications.mts";
import { listingCard, paysListing } from "./creator-credits.mts";
import type { Made } from "./creator.mts";
import type { Asked } from "./asked.mts";

const creator = "0x" + "a".repeat(40), other = "0x" + "b".repeat(40), contract = "0x" + "c".repeat(40);
const item: Made = { name: "Hat on sale", contract, itemId: "0", category: "wearable", available: 2, listed: true, trade: "one" };
const listing = (signer = creator, assetType = 2, amount = "100000000000000000", beneficiary = creator) => ({
  id: "one", chainId: AMOY.chain.id, contract: AMOY.marketplace, signature: "0x12", signer,
  sent: [{ assetType: 4, contractAddress: contract, itemId: "0" }],
  received: [{ assetType, contractAddress: AMOY.mana, amount, beneficiary }],
});

test("a creator's listing is read only when it is its own, for that many Credits", async t => {
  let sale = listing();
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: sale }));
  const read = () => listingCard("https://shop.example", item, creator, 1);
  assert.equal((await read()).price, "0.1");
  for (const wrong of [listing(other), listing(creator, 1), listing(creator, 2, "200000000000000000"), listing(creator, 2, undefined, other)]) {
    sale = wrong;
    await assert.rejects(read(), /own listing at 1 Credits/);
  }
});

test("nothing is signed before the listing was read, or for another call", () => {
  const asked = { what: "to pay with Credits with a signature", contract, by: { chain: AMOY.chain.id, from: other } } as unknown as Asked;
  assert.throws(() => paysListing(asked, other, undefined, true), /before the listing/);
  const card = { name: item.name, credits: 1, contract, itemId: "0", price: "0.1", trade: { id: "one", signature: "0x12", signer: creator, currency: "dollars" as const, beneficiary: creator } };
  assert.throws(() => paysListing(asked, other, card, true), /The wallet was asked/);
});

test("a sale's notice links to the item or to its copy", () => {
  const n = (link: string) => ({ metadata: { link } }) as Notice;
  assert.ok(linksToItem(n(`https://any.example/contracts/${contract}/items/0`), item));
  assert.ok(!linksToItem(n(`https://any.example/contracts/${contract}/items/10`), item));
  assert.ok(!linksToItem(n(`https://any.example/contracts/${contract}/tokens/0`), item));
});

test("a discounted purchase carries the creator's own coupon, for that item and that many Credits", async () => {
  const { encodeAbiParameters, encodeFunctionData, parseEther, toHex } = await import("viem");
  const { CALLS } = await import("./asked.mts");
  const { AMOY_CREDITS_MANAGER, AMOY_DISCOUNTS } = await import("./contracts.mts");
  const { A_PART, rootOf } = await import("./stops.mts");
  const signature = toHex(1, { size: 65 }), couponed = toHex(3, { size: 65 }), salt = toHex(2, { size: 32 }), value = parseEther("3");
  const card = { name: "Hat", credits: 10, contract, itemId: "0", price: "1", trade: { id: "one", signature, signer: creator, currency: "dollars" as const, beneficiary: creator } };
  const checks = { uses: 1n, expiration: 0n, effective: 0n, salt, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: salt, allowedProof: [], externalChecks: [] };
  type Change = { off?: bigint; root?: string; by?: string; address?: string; coupons?: number; name?: string; price?: string; to?: string; cents?: number; mana?: bigint };
  const asks = (x: Change = {}) => {
    const trades = [{ signer: creator, signature, checks,
      sent: [{ assetType: 4n, contractAddress: contract, value: 0n, beneficiary: x.to ?? other, extra: "0x" }],
      received: [{ assetType: 2n, contractAddress: AMOY.mana, value: parseEther(x.price ?? "1"), beneficiary: creator, extra: "0x" }] }];
    const coupon = { signature: x.by ?? couponed, checks, couponAddress: x.address ?? AMOY_DISCOUNTS, callerData: "0x",
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "bytes32" }], [A_PART, x.off ?? 200_000n, (x.root ?? rootOf(contract)) as `0x${string}`]) };
    const data = encodeFunctionData({ abi: CALLS, functionName: x.name ?? "acceptWithCoupon", args: x.name ? [trades] : [trades, Array(x.coupons ?? 1).fill(coupon)] } as never) as string;
    return { what: "to pay with Credits, with a signature", by: { chain: AMOY.chain.id, from: other }, contract: AMOY_CREDITS_MANAGER,
      credits: [{ salt, value, expires: 10n, signature, most: value, cents: x.cents ?? 80, items: [] }],
      call: { name: "useCredits", args: [{ credits: [{ salt, value, expiresAt: 10n }], creditsSignatures: [signature], maxUncreditedValue: x.mana ?? 0n, maxCreditedValue: value,
        customExternalCallSignature: "0x", externalCall: { target: AMOY.marketplace, selector: data.slice(0, 10), data: "0x" + data.slice(10) } }] } } as unknown as Asked;
  };
  const off = { credits: 8, pct: 20, signature: couponed as string | undefined };
  const pays = (asked: Asked, discount: typeof off | undefined = off) => paysListing(asked, other, card, true, discount);
  assert.match(pays(asks()), /with a signature/);
  const wrong: Change[] = [{ off: 100_000n }, { root: rootOf(other) }, { by: signature }, { address: AMOY.marketplace }, { coupons: 2 }, { coupons: 0 }, { name: "accept" },
    { price: "0.8" }, { to: creator }, { cents: 100 }, { mana: 1n }];
  for (const x of wrong) assert.throws(() => pays(asks(x)), JSON.stringify(x, (_, v) => typeof v === "bigint" ? String(v) : v));
  assert.throws(() => pays(asks(), { ...off, signature: undefined }), /differs/);
  assert.throws(() => paysListing(asks({ cents: 100 }), other, card, true), /differs/, "a coupon that nobody expects");
  assert.throws(() => paysListing(asks(), other, card, false, off), /Expected one/, "a made-up credit");
});
