import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toBytes } from "viem";
import { filteredCatalogue } from "./cases-browse.mts";
import { cartItems } from "./cases-cart.mts";
import { CASES } from "./cases.mts";
import { activeProfile } from "./profile.mts";
import { manaResale } from "./world-browse.mts";
import { creatorLabels } from "./world-search.mts";
import { SEPOLIA } from "./places.mts";
import { SEPOLIA_NAMES } from "./contracts.mts";

const site = "https://shop.example";
const names = () => CASES.find(s => s.id === "UC-32a")!.pending!(site, { gas: true, a: SEPOLIA.mana, b: SEPOLIA.marketplace });
for (const [what, read] of Object.entries({
  catalogue: () => filteredCatalogue(site, 0),
  creator: () => creatorLabels(site, SEPOLIA.mana),
  profile: () => activeProfile(site, SEPOLIA.mana),
  resale: () => manaResale(site),
  cart: () => cartItems(site, SEPOLIA.mana, [1]),
  names,
})) test(what + " releases an unsuccessful response and reports its status", async t => {
  let released = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/v1/items?")) return Response.json({ data: [
      { contractAddress: SEPOLIA.mana, itemId: "1", available: 2, priceCurrency: "MANA", price: "1" },
    ] });
    return new Response(new ReadableStream({
      cancel() { released++; },
    }), { status: 503 });
  });
  await assert.rejects(read(), /503/);
  assert.equal(released, 1);
});

test("a paid NAME needs an answer for the requested registration", async t => {
  let reply: unknown;
  const request = t.mock.method(globalThis, "fetch", async () =>
    typeof reply === "string" ? new Response(reply) : Response.json(reply));
  for (reply of ["not JSON", null, {}, { offers: [] }, { offers: [null] }, { offers: [{ error: "unavailable" }] }])
    await assert.rejects(names());
  reply = { offers: [{ message: "chain " + SEPOLIA.chain.id + " is not one the Shop settles on" }] };
  assert.match((await names())!, /settle NAMEs/);
  let wrongChain = true;
  request.mock.mockImplementation(async (_url: unknown, init?: RequestInit) => {
    const { asset, listing } = JSON.parse(String(init?.body)).lines[0];
    assert.equal(asset.contract, SEPOLIA_NAMES);
    assert.equal(asset.token.tokenId, String(BigInt(keccak256(toBytes(listing.name)))));
    if (wrongChain) asset.chainId = 1;
    return Response.json({ offers: [{ asset, sale: "primaryNameRegistration" }] });
  });
  await assert.rejects(names(), /registration offer/);
  wrongChain = false;
  assert.equal(await names(), null);
});
