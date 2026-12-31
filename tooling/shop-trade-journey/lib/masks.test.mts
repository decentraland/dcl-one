import assert from "node:assert/strict";
import { it } from "node:test";
import { parseEther, parseGwei } from "viem";
import type { Asked } from "./asked.mts";
import { CASES } from "./cases.mts";
import { SEPOLIA_MASKS } from "./contracts.mts";
import type { ChainClient } from "./funding.mts";
import { maskBatch, maskBudget, tradesMasks, withMaskChecks } from "./masks.mts";
import { allowedTo, AMOY, SEPOLIA } from "./places.mts";
import { sendOffer } from "./shop.mts";
import { letsSell, letsSpendMana, maskEnd, signs, transfers } from "./stops.mts";

const batch = CASES.filter(s => tradesMasks(s) && s.id !== "UC-43b");
it("keeps a mask purchase in a batch of its own", () => {
  const purchase = { id: "UC-43b" };
  assert.ok(tradesMasks(purchase));
  assert.ok(maskBatch([purchase], false));
  assert.throws(() => maskBatch([purchase, ...batch], true));
});
const [a, b] = [AMOY.mana, SEPOLIA.mana];
const chain = SEPOLIA.chain.id;

it("allows the listing alone and keeps the sale and transfer together outside local Anvil", () => {
  assert.deepEqual(batch.map(s => s.id), ["UC-43c", "UC-43d", "UC-43e"]);
  assert.ok(maskBatch(batch, false));
  assert.throws(() => maskBatch(batch.toReversed(), true));
  assert.ok(maskBatch(batch.slice(1), false));
  assert.ok(maskBatch(batch.slice(1), true));
  for (const pair of [batch.slice(0, 2), [batch[0]!, batch[2]!], batch.slice(1).reverse(), [batch[1]!, batch[1]!]]) {
    assert.throws(() => maskBatch(pair, false));
    assert.throws(() => maskBatch(pair, true));
  }
  assert.throws(() => maskBatch([batch[1]!, batch[2]!, batch[0]!], false));
  assert.throws(() => maskBatch([{ id: "UC-43b" }, ...batch.slice(1)], false));
  assert.ok(maskBatch([batch[0]!], false));
  for (const s of batch.slice(1)) assert.throws(() => maskBatch([s], false));
  for (const s of batch) assert.ok(maskBatch([s], true));
  for (const x of batch) for (const y of batch) for (const z of batch) {
    if (x === batch[0] && y === batch[1] && z === batch[2]) continue;
    assert.throws(() => maskBatch([x, y, z], false));
  }
  for (const x of batch) for (const y of batch) {
    if (x === batch[1] && y === batch[2]) continue;
    assert.throws(() => maskBatch([x, y], false));
  }
  assert.ok(!allowedTo(a, true)[chain]!.includes(SEPOLIA_MASKS));
  assert.ok(allowedTo(a, true, [], true)[chain]!.includes(SEPOLIA_MASKS));
});

it("reserves cleanup across both wallets and refuses even one wei over the batch limit", () => {
  const reserve = maskBudget();
  const price = parseGwei("1");
  assert.throws(() => reserve(AMOY.chain.id, 1n, price, false));
  reserve(chain, 600_000n, price, false);
  reserve(chain, 1_000_000n, price, false);
  assert.throws(() => reserve(chain, 1n, 1n, false));
  reserve(chain, 400_000n, price, true);
  assert.throws(() => reserve(chain, 1n, 1n, true));
});

it("blocks before the batch if a permission, an offer or too few distinct owned masks are in the way", async t => {
  let allowance = 1n, fee = 25_000n, balance = parseEther("1");
  let bids: unknown = { total: 0, results: [] };
  let owned = ["4", "4", "5"];
  let offer = true;
  const rpc = { readContract: async ({ functionName, args }: { functionName: string; args: bigint[] }) => {
    switch (functionName) {
      case "allowance": return allowance;
      case "balanceOf": return balance;
      case "feeRate": return fee;
      case "ownerOf": return args[0] === 6n ? b : a;
      default: throw new Error("unexpected call");
    }
  } } as unknown as ChainClient;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const q = new URL(url).searchParams;
    if (q.has("bidder")) {
      assert.deepEqual([q.get("bidder"), q.get("status"), q.get("network")], [b.toLowerCase(), "open", "ETHEREUM"]);
      return Response.json({ data: bids });
    }
    if (q.has("tokenId")) return Response.json({ data: { results: offer && q.get("tokenId") === "5" ? [{}] : [] } });
    return Response.json({ data: owned.map(tokenId => ({ nft: { tokenId, owner: a } })) });
  });
  const blocked = (n = 0) => withMaskChecks(batch[n]!, rpc, batch.slice(n)).pending!("https://testnet.example.com", { gas: true, a, b });
  const alone = () => withMaskChecks(batch[0]!, rpc, batch.slice(0, 1)).pending!("https://[::1]", { gas: true, a, b });
  assert.match(await alone() ?? "", /already lets/);
  assert.match(await blocked() ?? "", /already lets/);
  allowance = 0n;
  bids = { results: [], total: 1 };
  assert.match(await alone() ?? "", /open offer/);
  assert.match(await blocked() ?? "", /open offer/);
  bids = {};
  assert.match(await blocked() ?? "", /did not confirm/);
  bids = { results: [], total: 0 };
  assert.match(await blocked() ?? "", /needs 2 free masks/);
  assert.equal(await alone(), null);
  owned = ["5"];
  assert.match(await alone() ?? "", /needs 1 free mask .*has 0/);
  owned = ["4", "5"];
  assert.equal(await blocked(2), null);
  offer = false;
  assert.equal(await blocked(), null);
  assert.equal(await blocked(1), null);
  owned = ["4", "6"];
  assert.match(await blocked(1) ?? "", /has 1/);
  const purchase = CASES.find(s => s.id === "UC-43b")!;
  const buy = () => withMaskChecks(purchase, rpc, [purchase]).pending!("https://shop.example", { gas: true, a, b });
  assert.equal(await buy(), null);
  fee = 0n;
  assert.match(await buy() ?? "", /fee/);
  assert.match(await blocked(1) ?? "", /fee/);
  fee = 25_000n;
  balance--;
  assert.match(await buy() ?? "", /1 MANA for the purchase/);
  assert.match(await blocked(1) ?? "", /needs 1 MANA/);
});

it("reads the date on the form before sending the wallet offer", async () => {
  const readAt = new Date(2026, 11, 30, 16).getTime();
  assert.equal(maskEnd(30, { date: "2027-01-29", readAt }), new Date(2027, 0, 29, 23, 59, 59).getTime() / 1000);
  let presses = 0;
  const dialog = {
    getByLabel: () => ({ isVisible: async () => true, waitFor: async () => {}, fill: async () => {} }),
    getByRole: () => ({ waitFor: async () => {}, click: async () => { presses++; } }),
    locator: (selector: string) => {
      assert.equal(selector, 'input[type="date"]:visible');
      return { inputValue: async () => "2027-01-06" };
    },
  };
  const page = { getByRole: () => dialog };
  await assert.rejects(sendOffer(page as never, "1", { shot: async () => {} } as never, date => maskEnd(30, { date, readAt })), /2027-01-06.*2027-01-29/);
  assert.equal(presses, 0);
});

it("checks mask dates, approval amount, transfer recipient and extra data before signing", () => {
  const token = { contract: SEPOLIA_MASKS, tokenId: "4" };
  const mask = { kind: "token" as const, contract: token.contract, value: 4n, to: b };
  const mana = { kind: "MANA" as const, contract: SEPOLIA.mana, value: parseEther("1"), to: a };
  for (const kind of ["listing", "wallet offer", "email offer"] as const) {
    const offer = kind !== "listing";
    const email = kind === "email offer";
    const readAt = Date.now();
    const end = new Date(readAt + (email ? 0 : 30) * 86_400_000);
    if (email) end.setDate(end.getDate() + 1);
    const expires = end.setHours(23, 59, 59, 0) / 1000;
    const asked: Asked = {
      what: "to sign", by: { from: offer ? b : a, chain }, contract: SEPOLIA.marketplace,
      trade: { gives: [offer ? mana : mask], gets: [offer ? mask : mana], expires, starts: 0, uses: 1, conditions: 0, reserved: false },
    };
    const date = end.toLocaleDateString("sv-SE");
    const check = signs(offer ? "offer" : "listing", token, "1", SEPOLIA, email ? "email" : offer ? { date, readAt } : undefined);
    check(asked);
    if (offer) assert.throws(() => signs("offer", token, "1", SEPOLIA, email ? undefined : "email")(asked));
    for (const offset of [-1, 1]) {
      asked.trade!.expires = expires + offset;
      assert.throws(() => check(asked));
    }
  }
  const spend = letsSpendMana(SEPOLIA.marketplace, "1", "1", SEPOLIA);
  const approve = (amount: bigint) => spend({ by: { from: b, chain }, what: "pay the gas", contract: SEPOLIA.mana, call: { name: "approve", args: [SEPOLIA.marketplace, amount] } });
  approve(mana.value);
  assert.throws(() => approve(mana.value + 1n));
  const allow = letsSell(token.contract, true, SEPOLIA.marketplace, SEPOLIA);
  const grant = (operator: string, on = true) => allow({ by: { from: a, chain }, what: "pay the gas",
    contract: token.contract, call: { name: "setApprovalForAll", args: [operator, on] } });
  grant(SEPOLIA.marketplace);
  assert.throws(() => grant(AMOY.marketplace));
  assert.throws(() => grant(SEPOLIA.marketplace, false));
  const move = transfers(token, a, b, true, SEPOLIA);
  const send = (to: string, data = "0x") => move({ by: { from: a, chain }, what: "pay the gas", contract: token.contract, call: { name: "safeTransferFrom", args: [a, to, 4n, data] } });
  send(b);
  assert.throws(() => send(a));
  assert.throws(() => send(b, "0xff"));
});
