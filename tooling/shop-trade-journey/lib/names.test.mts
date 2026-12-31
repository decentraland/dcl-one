import assert from "node:assert/strict";
import { it } from "node:test";
import { encodeFunctionData, erc20Abi, erc721Abi, parseEther, toHex, type Hex } from "viem";
import { SEPOLIA_NAMES } from "./contracts.mts";
import { CASES } from "./cases.mts";
import { stillForSale } from "./cases-ethereum.mts";
import { Waiting } from "./evidence.mts";
import type { StepTools } from "./evidence.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { onPaper, startsBlocked, type Context, type Person } from "./scenarios.mts";

import { profileEntity, profileOrigin } from "./signed.mts";
import { returnedFromSetup, activeProfile, assignedProfile, restoreIfAssigned } from "./profile.mts";

const nameCase = (id: string) => CASES.find((s) => s.id === id)!;
const a = AMOY.mana;
const b = SEPOLIA.mana;

const row = { type: "profile", id: "before", pointers: [a.toLowerCase()], metadata: { extra: 1, avatars: [{
  name: "First", version: 5, hasClaimedName: false, description: "kept",
  avatar: { snapshots: { face256: "old" }, wearables: ["hat"], emotes: [] },
}] } };

it("builds the same profile entity as Sites and restricts where it can be restored", () => {
  // buildEntity in Sites' catalyst/deployment.ts with this metadata, timestamp and an empty file map.
  const entity = profileEntity("example", { avatars: [{ name: "Before", version: 7 }] }, 123);
  assert.equal(entity.id, "bafkreibzsugzexyvhpntx3bacrrofdak2w2l5bcxbdvzxjwr36jt2gsbmu");
  assert.throws(() => profileEntity("example", "x".repeat(262_144), 0));
  const origin = "https://shop.example";
  profileOrigin(origin, origin);
  profileOrigin("http://127.0.0.1:8000");
  for (const bad of [origin + "/other", "https://other.example", "http://localhost.example", "http://user@localhost", "http://shop.example"]) {
    assert.throws(() => profileOrigin(bad, origin));
  }
});

it("accepts the same site's Shop overview after profile creation", () => {
  const origin = "https://shop.example";
  for (const path of ["/shop", "/shop/overview"]) assert.ok(returnedFromSetup(new URL(path, origin), origin));
  for (const path of ["/shop/items", "/shop/overview/other", "https://other.example/shop/overview"]) assert.ok(!returnedFromSetup(new URL(path, origin), origin));
});

it("creates a profile only for an empty successful answer for this account", async (t) => {
  let answer = Response.json([]);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://shop.example/content/entities/active");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), { pointers: [a.toLowerCase()] });
    return answer;
  });
  const read = () => activeProfile("https://shop.example", a.toUpperCase());
  assert.equal(await read(), null);
  answer = Response.json([], { status: 503 });
  await assert.rejects(read());
  for (const bad of [null, {}, [row, row], [{ ...row, pointers: [b] }], [{ ...row, metadata: { avatars: [] } }]]) {
    answer = Response.json(bad);
    await assert.rejects(read());
  }
  answer = Response.json([row]);
  assert.deepEqual(await read(), row);
});

it("checks the whole assigned profile and restores a failed assignment only while it belongs to this run", async () => {
  const avatar = { ...row.metadata.avatars[0]!, name: "New", version: 6, hasClaimedName: true, avatar: { wearables: ["hat"], emotes: [] } };
  const current = { ...row, id: "after", metadata: { ...row.metadata, avatars: [avatar] } };
  assert.ok(assignedProfile(row, current, "New"));
  for (const change of [{ version: 7 }, { name: "Else" }, { hasClaimedName: false }, { description: "lost" }, { avatar: row.metadata.avatars[0]!.avatar }]) {
    assert.ok(!assignedProfile(row, { ...current, metadata: { ...current.metadata, avatars: [{ ...avatar, ...change }] } }, "New"));
  }
  const changed = { ...current, metadata: { ...current.metadata, extra: 2 } };
  assert.ok(!assignedProfile(row, changed, "New"));
  let restored = 0;
  const publish = async (id: string, metadata: unknown) => {
    assert.equal(id, "after");
    assert.deepEqual(metadata, { ...row.metadata, avatars: [{ ...row.metadata.avatars[0], version: 7 }] });
    restored++;
  };
  await restoreIfAssigned(row, row, "New", publish);
  await assert.rejects(restoreIfAssigned(row, changed, "Other", publish));
  assert.equal(restored, 0);
  await restoreIfAssigned(row, changed, "New", publish);
  assert.equal(restored, 1);
});

it("paid transfers return A's NAME on failure and paid repricing stages nothing", async t => {
  let owner = b, bids = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const q = new URL(url).searchParams;
    if (url.includes("/bids?")) return Response.json({ data: { results: bids ? [{ id: "1" }] : [] } });
    return Response.json({ data: q.get("owner") === owner ? [{ nft: { tokenId: "5", owner } }] : [] });
  });
  for (const id of ["UC-33c", "UC-33e"]) {
    const row = nameCase(id);
    assert.equal(row.sends, "both");
    const needs = () => row.pending!("https://shop.example", { gas: true, a, b });
    owner = b;
    assert.ok(await needs());
    owner = a;
    bids = true;
    assert.ok(await needs());
    bids = false;
    assert.equal(await needs(), null);
    const paid = onPaper(row, true);
    assert.equal(paid.some(s => s.actor === "Staged"), false);
    assert.equal(onPaper(row).some(s => s.actor === "Staged"), id === "UC-33e");
    if (id === "UC-33e") {
      const titles = paid.map(s => s.name).join(" ");
      assert.match(titles, /9000 MANA.*9500 MANA/);
      assert.doesNotMatch(onPaper(row).map(s => s.name).join(" "), /9000|9500/);
    }
    if (id === "UC-33c") {
      assert.ok(paid.at(-1)?.always && paid.at(-1)?.part === "after");
      assert.ok(!onPaper(row).some(s => s.always));
    }
  }
});

it("returns only the NAME that left A, once, and never sends while B's return is uncertain", async t => {
  let owner = a, returned = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.includes("/bids?") ?
    { data: { results: [] } } : { data: [{ nft: { tokenId: "5", owner } }] }));
  const buyer = { name: "B", address: b, relayed: [], wallet: { lost: 0, sent: [], wanted: [],
    sendOwn: async (tx: { to: Hex; data: Hex }, id: number) => {
      assert.equal(id, SEPOLIA.chain.id);
      assert.equal(tx.to, SEPOLIA_NAMES);
      assert.equal(tx.data, encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [b, a, 5n] }));
      owner = a;
      returned++;
      return "receipt";
    },
  } };
  const chain = { chain: SEPOLIA.chain, getBlockNumber: async () => 10n, readContract: async () => owner,
    waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 10n }) };
  const steps = nameCase("UC-33c").steps({ gas: true, sites: "https://shop.example", chain, b: buyer,
    a: { name: "A", address: a, relayed: [], wallet: { lost: 0, sent: [], wanted: [] } } } as unknown as Context);
  const tools = { wait: async (_: string, probe: () => Promise<unknown>) => probe() } as unknown as StepTools;
  await steps[0]!.run(tools);
  const finish = () => steps.at(-1)!.run(tools);
  await finish();
  assert.equal(returned, 0);
  owner = b;
  buyer.wallet.lost = 1;
  await assert.rejects(finish(), /nothing else is sent/);
  buyer.wallet.lost = 0;
  await finish();
  await finish();
  assert.equal(returned, 1);
  assert.equal(owner, a);
});

it("selects only the seller's free token and never probes an old listing or an invented trade", async t => {
  let owner = a;
  let busy = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/bids?")) return Response.json({ data: { results: busy ? [{}] : [] } });
    assert.ok(url.includes("/nfts?") && !url.includes("isOnSale=true"));
    return Response.json({ data: [{ nft: { tokenId: "5", owner } }] });
  });
  for (const [id, seller] of [["UC-33a", a], ["UC-33f", b], ["UC-43b", a]] as const) {
    const row = nameCase(id);
    assert.equal(row.sends, "both");
    for (const gas of [true, false]) {
      const why = () => row.pending!("https://shop.example", { gas, a, b });
      owner = seller === a ? b : a;
      assert.ok(await why());
      owner = seller;
      busy = true;
      assert.ok(await why());
      busy = false;
      assert.equal(await why(), null);
      const steps = onPaper(row, gas);
      assert.equal(steps.some(s => s.actor === "Staged"), !gas);
      assert.equal(steps.some(s => s.stops), id !== "UC-33f");
      assert.ok(steps.some(s => s.name.includes(id === "UC-33f" ? "9000 MANA" : "1 MANA")));
    }
  }
});

it("holds only B's exact direct Sepolia MANA approval for a V3 purchase", () => {
  for (const id of ["UC-33a", "UC-43b"]) {
    const check = onPaper(nameCase(id)).find(s => s.stops)!.stops!;
    const ask = { what: "to approve and pay the gas", by: { chain: SEPOLIA.chain.id, from: b },
      contract: SEPOLIA.mana, call: { name: "approve", args: [SEPOLIA.marketplace, parseEther("1")] } };
    check(ask);
    for (const patch of [{ contract: AMOY.mana }, { by: { chain: AMOY.chain.id, from: b } }, { what: "to sign" },
      { call: { ...ask.call, args: [AMOY.marketplace, parseEther("1")] } },
      { call: { ...ask.call, args: [SEPOLIA.marketplace, parseEther("1") + 1n] } }])
      assert.throws(() => check({ ...ask, ...patch }));
  }
});

it("blocks a third buyer without treating B's own purchase as a competing sale", async () => {
  let owner = a;
  const c = { a: { address: a }, b: { address: b }, chain: { readContract: async () => owner } } as unknown as Context;
  const check = () => stillForSale(c, { contract: SEPOLIA_NAMES, tokenId: "7" });
  await check();
  owner = SEPOLIA.marketplace;
  await assert.rejects(check(), e => e instanceof Waiting && /other than B/.test(e.message));
  owner = b;
  await assert.rejects(check(), e => e instanceof Error && !(e instanceof Waiting));
});

it("assigns only after paying for a NAME and restores the profile even on failure", () => {
  const scenario = nameCase("UC-32h");
  assert.ok(startsBlocked(scenario));
  assert.ok(!startsBlocked(scenario, true));
  const steps = onPaper(scenario, true);
  const purchase = onPaper(nameCase("UC-32a"), true);
  assert.deepEqual(steps.slice(1, purchase.length).map(s => s.name), purchase.slice(0, -1).map(s => s.name));
  assert.match(steps[0]!.name, /profile/);
  const assign = steps[purchase.length]!;
  assert.match(assign.name, /Assign to avatar/);
  assert.deepEqual(assign.asks ?? [], []);
  assert.ok(!assign.stops);
  assert.ok(steps.at(-1)?.always);
  assert.match(steps.at(-1)!.name, /restore/);
});

it("stages only the buyer's Sepolia MANA in the page and its wallet when nothing is sent", async () => {
  let routes = 0;
  const x = { name: "A", address: a, wallet: { holds: true, reads: [] }, page: { getByRole: () => ({}), route: async () => { routes++; } } } as unknown as Person;
  const first = (gas: boolean) => nameCase("UC-32a").steps({ gas, a: x } as Context)[0]!;
  await first(false).run({} as StepTools);
  assert.equal(routes, 1);
  const balance = (who: Hex) => encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const read = x.wallet.reads[0]!;
  assert.equal(read(SEPOLIA.chain.id, SEPOLIA.mana, balance(a)), toHex(parseEther("150"), { size: 32 }));
  assert.equal(read(AMOY.chain.id, SEPOLIA.mana, balance(a)), null);
  assert.equal(read(SEPOLIA.chain.id, AMOY.mana, balance(a)), null);
  assert.equal(read(SEPOLIA.chain.id, SEPOLIA.mana, balance(b)), null);
  assert.equal(read(SEPOLIA.chain.id, SEPOLIA.mana, "0x"), null);
  x.wallet.holds = false;
  await assert.rejects(first(false).run({} as StepTools), /sends nothing/);
  assert.notEqual(first(true).actor, "Staged");
});
