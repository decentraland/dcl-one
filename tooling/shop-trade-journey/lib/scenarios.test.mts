import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { pad, toEventSelector, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CASES } from "./cases.mts";
import { TWO_DAYS } from "./case.mts";
import { opensAtPrice, withRentalClock } from "./cases-ethereum.mts";
import { clientAt } from "./funding.mts";
import { leavesOut, type Asked } from "./forecast.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND } from "./contracts.mts";
import { waitUntil } from "../../../library/async/index.ts";
import { LATE_MS } from "./direct.mts";
import { Held, Waiting, type StepTools } from "./evidence.mts";
import { SEPOLIA } from "./places.mts";
import { eachOf, EMOTES, inMyItems, onPaper, PAGE_MS, SCENARIOS, shownAsOwner, siteCaughtUp, startsBlocked, useCaseOf, type Context, type Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";

for (const [name, list] of [["the journeys", SCENARIOS], ["the use cases", CASES]] as const) describe(`${name}, on paper`, () => {
  it("have a number each", () => assert.equal(new Set(list.map((s) => s.uc)).size, list.length));
  it("say what happens, before they run", () => {
    for (const s of list) assert.deepEqual(useCaseOf(s).planned.some((p) => p.part === "when" || p.part === "then") ? [] : ["nothing happens"], [], s.id);
  });
  it("have no two steps of the same name", () => {
    for (const s of list) assert.equal(new Set(useCaseOf(s).planned.map((p) => p.name)).size, useCaseOf(s).planned.length, s.id);
  });
});

describe("the price of a used NAME or Ethereum wearable", () => {
  const open = async (expected: string, prices: string[]) => {
    let reads = 0;
    const locator = {
      first: () => locator,
      getByTestId: (id: string) => {
        assert.equal(id, "price-network");
        return { isVisible: async () => prices[reads - 1]?.includes("MANA") };
      },
      isVisible: async () => true,
      innerText: async () => prices[reads++],
    };
    const page = { goto: async () => {}, getByTestId: (id: string) => {
      assert.equal(id, "item-price");
      return locator;
    } };
    const s: Pick<StepTools, "wait"> = {
      async wait(what, probe, ms) {
        assert.equal(ms, PAGE_MS);
        for (let n = 0; n < prices.length; n++) {
          const result = await probe();
          if (result !== undefined) return result;
        }
        throw new Error(`Timed out: ${what}`);
      },
    };
    await opensAtPrice({ sites: "https://shop.example" } as Context, { page } as unknown as Person, { contract: "collection", tokenId: "2" }, expected, s);
    return reads;
  };
  it("waits past the initial status and the previous price for exactly the requested amount", async () => {
    assert.equal(await open("1", ["Not for Sale", "1 MANA"]), 2);
    assert.equal(await open("1.5", ["1 MANA", "1.5 MANA"]), 2);
  });
  it("fails with the last displayed price after the full wait", async () => {
    for (const wrong of ["1.5 MANA", "11 MANA", "1,000 MANA", "1 Credits", "Not for Sale"]) {
      await assert.rejects(open("1", ["Not for Sale", wrong]), (e) => e instanceof Error && e.message.includes(`“${wrong}”`) && e.message.includes("1 MANA"));
    }
  });
});

describe("the use cases in a run that sends", () => {
  const sending = CASES.filter((s) => s.sends);
  it("have every step, and no two of the same name", () => {
    for (const s of sending) {
      const real = onPaper(s, true);
      assert.deepEqual(real.filter((x) => x.blocked).map((x) => x.name), [], s.id);
      assert.equal(new Set(real.map((x) => x.name)).size, real.length, s.id);
    }
  });
  it("start, whatever they wait for in one that doesn't", () => {
    const waiting = sending.filter((s) => startsBlocked(s));
    assert.deepEqual(waiting.map((s) => s.id), ["UC-01b", "UC-02d", "UC-05f", "UC-08h", "UC-11e", "UC-12e", "UC-12f", "UC-18b", "UC-19c", "UC-19e", "UC-20g", "UC-21c", "UC-27d", "UC-30c", "UC-32h"]);
    assert.ok(waiting.every((s) => !startsBlocked(s, true)));
  });
  it("stage no listing and no offer", () => {
    for (const s of sending) assert.deepEqual(onPaper(s, true).filter((x) => x.actor === "Staged").map((x) => x.name), [], s.id);
  });
  it("wait for the seller's notice of every sale, also when it took an offer", () => {
    const accepting = sending.map((s) => [s.id, onPaper(s, true).map((x) => x.name).filter((name) => name.includes("is notified:"))] as const).filter(([, told]) => told.some((name) => name.endsWith("the offer was accepted")));
    assert.deepEqual(accepting, [
      ["UC-18a", ["A is notified: the token sold", "B is notified: the offer was accepted"]],
      ["UC-18b", ["B is notified: the token sold", "A is notified: the offer was accepted"]],
      ["UC-27a", ["A is notified: the token sold", "B is notified: the offer was accepted", "B is notified: it received the land"]],
      ["UC-27d", ["B is notified: the offer was accepted", "B is notified: it received the land"]],
      ["UC-43d", ["A is notified: an offer on the token", "A is notified: the token sold", "B is notified: the offer was accepted"]],
      ["UC-44c", ["A is notified: the token sold", "B is notified: the offer was accepted", "B is notified: it received the land"]],
    ]);
  });
  it("wait for the notice of every LAND that arrives", () => {
    const told = sending.flatMap((s) => onPaper(s, true).filter((x) => x.name.endsWith("it received the land")).map((x) => `${s.id} ${x.actor}`));
    assert.deepEqual(told, ["UC-25a B", "UC-25b B", "UC-25c B", "UC-27a B", "UC-27d B", "UC-29h B", "UC-30a A", "UC-30d A", "UC-31a B", "UC-31c B", "UC-44c B", "UC-44e B", "UC-44e A"]);
  });
  it("lists the same LAND before renting it, then observes the sale after claiming it", () => {
    const steps = (id: string) => onPaper(CASES.find((s) => s.id === id)!, true);
    const rental = steps("UC-29g");
    const claim = steps("UC-30d");
    assert.deepEqual(claim.slice(0, rental.length).map((s) => s.name), rental.map((s) => s.name));
    assert.deepEqual(claim.slice(rental.length, rental.length + 4).map((s) => s.name), [
      "The rental of this LAND ends",
      "A claims it, and pays the fee",
      "A checks the claimed LAND on the LAND page without reloading and after reloading",
      "B checks the old sale on the page and in the Shop's API",
    ]);
  });
  it("turn on the permission to rent a LAND out again, which an earlier batch may have put back to off", () => {
    const names = (sends: boolean) => onPaper(CASES.find((s) => s.id === "UC-30b")!, sends).map((x) => x.name);
    const on = "A lets the Rentals contract use its LAND";
    assert.deepEqual([names(true).indexOf(on), names(false).indexOf(on)], [1, -1]);
  });
  it("blocks UC-30d in the plan and the batch before looking for a parcel without a rental clock", async (t) => {
    const claim = CASES.find((s) => s.id === "UC-30d")!;
    const reads = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
    const site = "https://shop.example";
    assert.equal(await leavesOut(claim, { origin: site, wallets: {} } as Asked), TWO_DAYS);
    assert.equal(await claim.pending!(site, { gas: true, a: "0xa", b: "0xb" }), TWO_DAYS);
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(claim.mayBeFreed, undefined);
  });
  it("requires a planned time change and a local Anvil before starting UC-30d", async (t) => {
    const claim = CASES.find((s) => s.id === "UC-30d")!;
    const other = CASES.find((s) => s.id === "UC-30a")!;
    const local = clientAt(SEPOLIA, "http://127.0.0.1:8545");
    const remote = clientAt(SEPOLIA, "https://rpc.example");
    let version = "anvil/v1.0.0";
    const reads: string[] = [];
    const read = async ({ method }: { method: string }) => {
      reads.push(method);
      if (!version) throw new Error("unavailable");
      return method === "eth_chainId" ? "0xaa36a7" : version;
    };
    t.mock.method(local, "request", read);
    t.mock.method(remote, "request", read);
    assert.equal(await withRentalClock(claim, local, false), claim);
    assert.equal(await withRentalClock(claim, remote, true), claim);
    assert.equal(await withRentalClock(other, local, true), other);
    assert.deepEqual(reads, []);
    for (version of ["Geth/v1", "unknown-anvil", ""]) assert.equal(await withRentalClock(claim, local, true), claim);
    version = "anvil/v1.0.0";
    const ready = await withRentalClock(claim, local, true);
    assert.equal(ready.mayBeFreed, true);
    assert.equal(await leavesOut(ready, {} as Asked), null);
    assert.deepEqual(reads, [...Array(4).fill("web3_clientVersion"), "eth_chainId"]);
  });
  it("wait when neither A nor B has a free LAND or Estate, for what starts with one", async (t) => {
    const [a, b] = [`0x${"aa".repeat(20)}`, `0x${"bb".repeat(20)}`] as const;
    let lands: { owner: string; tokenId: string; order?: object }[] = [];
    let offers: string[] = [];
    let silent = "";
    // How many the chain says that A holds.
    let held = 0;
    // These wait for the Estate registry's fingerprint first.
    const FINGERPRINT = ["UC-25b", "UC-44b", "UC-44c", "UC-44h"];
    const NAMED = ["UC-33a", "UC-33c", "UC-33e"];
    const WORN = ["UC-43b", "UC-43c", "UC-43d", "UC-43e"];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const q = new URL(url).searchParams;
      if (silent && url.includes(silent)) return new Response(null, { status: 503 });
      if (url.includes("/rpc/")) return Response.json({ result: `0x${held.toString(16).padStart(64, "0")}` });
      if (url.includes("/bids?")) return Response.json({ data: { results: offers.includes(q.get("tokenId")!) ? [{ id: "1" }] : [] } });
      return Response.json({ data: lands.filter((l) => l.owner === q.get("owner")).map(({ order, ...nft }) => ({ nft, order })) });
    });
    const chain = clientAt(SEPOLIA, "http://localhost:8545");
    t.mock.method(chain, "request", async ({ method }: { method: string }) => method === "eth_chainId" ? "0xaa36a7" : "anvil/v1.0.0");
    const local = await Promise.all(CASES.map((s) => withRentalClock(s, chain, true)));
    const asks = (id: string, gas = true) => local.find((s) => s.id === id)!.pending!("https://testnet.example.com", { gas, a, b });
    const starts = sending.filter((s) => s.on === SEPOLIA && !FINGERPRINT.includes(s.id) && onPaper(s, true).some((x) => /^A holds (a LAND|an Estate) that isn't on sale$/.test(x.name))).map((s) => s.id);
    assert.deepEqual(starts, ["UC-25a", "UC-25c", "UC-26a", "UC-26b", "UC-26c", "UC-27a", "UC-27b", "UC-28a", "UC-28b", "UC-28c", "UC-29a", "UC-29b", "UC-29g", "UC-29h", "UC-30d", "UC-31a", "UC-44d", "UC-44e"]);
    assert.deepEqual(local.filter((s) => s.mayBeFreed).map((s) => s.id), starts);
    // A wearable or a NAME is never someone else's.
    for (const id of [...NAMED, ...WORN]) assert.match((await asks(id, false)) ?? "", WORN.includes(id) ? /a wearable of our own/ : /a NAME of our own/, id);
    for (const id of starts) assert.deepEqual([(await asks(id))!.startsWith(`${id.startsWith("UC-44") ? "an Estate" : "a LAND"} of A's or B's`), await asks(id, false)], [true, null], id);
    for (const owner of [a, b]) {
      [lands, offers] = [[{ owner, tokenId: "1" }], []];
      assert.deepEqual([await asks("UC-31a"), await asks("UC-30d"), await asks("UC-43e", false)], [null, null, null]);
      offers = ["1"];
      assert.deepEqual([!!(await asks("UC-31a")), await asks("UC-43e", false)], [true, null]);
      [lands, offers] = [[{ owner, tokenId: "1", order: {} }], []];
      assert.ok(await asks("UC-31a"));
    }
    // B's stands in for A's only where A holds none at all: with one that the Shop hides, the case would fail at its first step.
    [lands, held] = [[{ owner: b, tokenId: "1" }], 1];
    for (const id of [...NAMED, ...WORN]) assert.match((await asks(id, false)) ?? "", /of our own/, id);
    // A Shop that doesn't answer is no wallet without a LAND: that would leave out what was asked for, and call it well done.
    [lands] = [[{ owner: a, tokenId: "1" }]];
    for (silent of ["/nfts?", "/bids?"]) await assert.rejects(asks("UC-31a"), /the Shop doesn't say/);
  });
  it("wait for the third wallet's key, where there are three", async () => {
    const waits = (gas: boolean, third?: Hex) => CASES.find((s) => s.id === "UC-19e")!.pending!("", { gas, a: "0x0a", b: "0x0b", third });
    assert.match((await waits(true))!, /third wallet/);
    assert.deepEqual([await waits(true, "0x0c"), await waits(false)], [null, null]);
  });
  it("wait for the creator's wallet and for items of its own with copies left", async (t) => {
    const waits = (id: string, third?: Hex) => CASES.find((s) => s.id === id)!.pending!("https://testnet.example.com", { gas: false, a: "0x0a", b: "0x0b", third });
    const row = (name: string, available: number) => ({ contractAddress: "0xCC", itemId: "1", name, category: "wearable", price: "0", available, priceCurrency: null });
    let rows = [row("Hat not on sale", 5)];
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: rows }));
    assert.match((await waits("UC-22b"))!, /E2E_CREATOR_KEY/);
    assert.equal(await waits("UC-22b", "0x0c"), null);
    // It needs the emote too.
    assert.match((await waits("UC-22f", "0x0c"))!, /approved by a curator/);
    rows = [row("Hat not on sale", 0)];
    assert.match((await waits("UC-22b", "0x0c"))!, /approved by a curator/);
  });
  it("wait for what is their own, where that is no free LAND", async (t) => {
    const at = { gas: true, a: `0x${"aa".repeat(20)}`, b: `0x${"bb".repeat(20)}` } as const;
    const waits = (id: string) => CASES.find((s) => s.id === id)!.pending!("https://testnet.example.com", at);
    // Neither A nor B holds a LAND or has rented one out, and the Estate registry has no fingerprint.
    t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.includes("/rpc/") ? { error: { message: "execution reverted" } } : url.includes("rentals-listings") ? { data: { results: [] } } : { data: [] }));
    for (const id of ["UC-25b", "UC-44b", "UC-44c", "UC-44h"]) assert.match((await waits(id))!, /Estate registry/, id);
    for (const id of ["UC-30a", "UC-30b"]) assert.match((await waits(id))!, /a day apart/);
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: { results: [{ contractAddress: SEPOLIA_LAND, tokenId: "1", startedAt: Date.now() - 2 * 86_400_000, rentedDays: 1 }] } }));
    for (const id of ["UC-30a", "UC-30b"]) assert.equal(await waits(id), null);
  });
  it("are all the ones with something to send, except switching payment methods, Credits with MANA, which only runs without gas, what a card pays for, an offer on someone else's item and the remaining email cases", () => {
    assert.deepEqual(CASES.filter((s) => !s.sends && !s.email && onPaper(s).some((x) => x.stops)).map((s) => s.id), ["UC-03a", "UC-04b", "UC-07f", "UC-08g", "UC-11k", "UC-11l", "UC-15f", "UC-16c", "UC-17d", "UC-17e", "UC-18f", "UC-18i", "UC-43a", "UC-44a", "IW-04", "IW-05"]);
  });
  it("end with what must be so after it", () => {
    for (const s of sending) assert.ok(onPaper(s, true).some((x) => x.part === "then") || s.id === "UC-21a", s.id);
  });
});

describe("the use cases about a wallet that can't sign", () => {
  const cases = CASES.filter((s) => s.id.startsWith("UC-45"));
  it("send nothing, wait for nothing, and expect the wallet to be asked for nothing", () => {
    assert.equal(cases.length, 11);
    for (const s of cases) assert.deepEqual([s.sends, s.blocked, onPaper(s).filter((x) => x.stops || x.asks).map((x) => x.name)], [undefined, undefined, []], s.id);
  });
});

describe("the use cases that wait for something", () => {
  it("say what, and only they have steps that can't run", () => {
    for (const s of CASES) assert.equal(onPaper(s).some((x) => x.blocked), s.blocked !== undefined, s.id);
  });
  it("have a window for each person who acts before the block", () => {
    for (const s of CASES.filter((c) => !startsBlocked(c))) assert.ok(s.roles.a ?? s.roles.b ?? (s.localOnly && !s.sends && s.third), s.id);
  });
});

describe("what a purchase of several items minted", () => {
  const [first, second] = ["1", "2"].map((itemId) => ({ contract: "0xAA", itemId }));
  const minted = (...items: { contract: string; itemId: string }[]) => items.map((i) => ({ ...i, contract: i.contract.toLowerCase() }));
  it("is each of them, in any order, as many times as it is there", () => {
    eachOf(minted(second!, first!), [first!, second!]);
    eachOf(minted(first!, first!), [first!, first!]);
  });
  it("is not two copies of one in place of the other, nor another collection's", () => {
    assert.throws(() => eachOf(minted(first!, first!), [first!, second!]), /minted items 1, 1, and it was of 1, 2/);
    assert.throws(() => eachOf(minted(first!), [first!, second!]), /minted items 1,/);
    assert.throws(() => eachOf(minted(first!, { ...second!, contract: "0xbb" }), [first!, second!]), /minted items/);
  });
});

describe("shownAsOwner", () => {
  const b = { name: "B", address: `0x${"bb".repeat(20)}` } as unknown as Person;
  const land: Token = { contract: SEPOLIA_LAND, tokenId: "7" };
  /** The Shop naming `owner`, on a site that has read who owns each LAND up to `read`. The chain is at block 100. */
  async function shows(t: TestContext, owner: string, read: number | null | undefined, token = land) {
    const [asked, waited] = [[] as string[], [] as string[]];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      asked.push(new URL(url).pathname);
      if (!url.includes("land-authz")) return Response.json({ data: [{ nft: { name: "", owner }, order: null }] });
      return read === undefined ? new Response(null, { status: 503 }) : Response.json({ cursor: { foldedBlock: read } });
    });
    const wait = async (what: string, probe: () => Promise<unknown>) => {
      waited.push(what);
      const got = await probe();
      if (got === undefined) throw new Error(`timed out: ${what}`);
      return got;
    };
    const told = await shownAsOwner({ sites: "https://testnet.example.com", chain: { getBlockNumber: async () => 100n } } as never, { wait } as never, token, b).then(() => "shown", (e: Error) => e);
    return { told, waited: waited.length, status: asked.filter((p) => p === "/lambdas/land-authz/status").length };
  }
  const other = `0x${"aa".repeat(20)}`;
  it("takes the Shop's word as soon as it names the new owner", async (t) => assert.deepEqual(await shows(t, b.address, undefined), { told: "shown", waited: 2, status: 0 }));
  it("waits while the site says that it hasn't read that far, or that it has read nothing", async (t) => {
    for (const [read, says] of [[99, /up to block 99, and B got this one by block 100/], [null, /up to no block that it says/]] as const) {
      const { told } = await shows(t, other, read);
      assert.ok(told instanceof Waiting);
      assert.match(told.message, says);
    }
  });
  it("fails at an answer that doesn't say how far, whatever else it says", async (t) => {
    for (const bad of [{}, { cursor: {} }, { cursor: "100" }, { cursor: { foldedBlock: "99" } }, { cursor: { foldedBlock: -1 } }, []]) {
      t.mock.method(globalThis, "fetch", async (url: string) => (url.includes("land-authz") ? Response.json(bad) : Response.json({ data: [{ nft: { name: "", owner: other }, order: null }] })));
      const wait = async (_: string, probe: () => Promise<unknown>) => (await probe()) ?? Promise.reject(new Error("timed out"));
      const e = await shownAsOwner({ sites: "https://testnet.example.com", chain: { getBlockNumber: async () => 100n } } as never, { wait } as never, land, b).catch((x: Error) => x);
      assert.ok(e instanceof Error && !(e instanceof Waiting), JSON.stringify(bad));
      assert.match(e.message, /has no “|is no block/);
    }
    t.mock.method(globalThis, "fetch", async (url: string) => (url.includes("land-authz") ? Response.json({ cursor: null }) : Response.json({ data: [{ nft: { name: "", owner: other }, order: null }] })));
    const none = await shownAsOwner({ sites: "https://testnet.example.com", chain: { getBlockNumber: async () => 100n } } as never, { wait: async (_: string, probe: () => Promise<unknown>) => (await probe()) ?? Promise.reject(new Error("timed out")) } as never, land, b).catch((x: Error) => x);
    assert.ok(none instanceof Waiting);
  });
  it("waits for a site that is behind also when the time runs out with a request on its way", async (t) => {
    const c = { sites: "https://testnet.example.com", chain: { getBlockNumber: async () => 100n } } as never;
    // The runner's own wait, with less time.
    const wait = (description: string, probe: () => Promise<unknown>) => waitUntil(probe as () => Promise<true | undefined>, { timeoutMs: 400, initialDelayMs: 1, maxDelayMs: 1, description });
    /** How it ends on a site that says 99 to its first `answers` requests, and never answers another. */
    const ends = async (answers: number, waits: () => Promise<unknown>) => {
      let asked = 0;
      t.mock.method(globalThis, "fetch", async (url: string) => {
        if (!url.includes("land-authz")) return Response.json({ data: [{ nft: { name: "", owner: other }, order: null }] });
        return asked++ < answers ? Response.json({ cursor: { foldedBlock: 99 } }) : new Promise<Response>(() => {});
      });
      const e = await waits().catch((x: Error) => x);
      assert.ok(e instanceof Error && asked === answers + 1);
      return e instanceof Waiting;
    };
    for (const waits of [() => shownAsOwner(c, { wait } as never, land, b), () => siteCaughtUp(c, { wait } as never, land, b, b, new Set())]) {
      assert.deepEqual([await ends(1, waits), await ends(0, waits)], [true, false]);
    }
  });
  it("fails when the site doesn't answer how far it has read", async (t) => {
    const { told } = await shows(t, other, undefined);
    assert.ok(told instanceof Error && !(told instanceof Waiting));
  });
  it("fails once the site has read it, and still names another", async (t) => {
    const { told } = await shows(t, other, 100);
    assert.ok(told instanceof Error && !(told instanceof Waiting));
    assert.match(told.message, /to show B as the owner/);
  });
  it("ends at the wallet's refusal, whatever it waits for", async () => {
    const wait = () => Promise.reject(new Held("the wallet declined"));
    await assert.rejects(shownAsOwner({ sites: "", chain: { getBlockNumber: async () => 100n } } as never, { wait } as never, land, b), Held);
  });
  it("waits for the site after a LAND comes back too, and is blocked while it is behind", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: string) => (url.includes("land-authz") ? Response.json({ cursor: { foldedBlock: 99 } }) : Response.json({ data: [{ nft: { name: "", owner: b.address }, order: null }] })));
    const wait = async (what: string, probe: () => Promise<unknown>) => (await probe()) ?? Promise.reject(new Error(`timed out: ${what}`));
    const caughtUp = siteCaughtUp({ sites: "https://testnet.example.com", chain: { getBlockNumber: async () => 100n } } as never, { wait } as never, land, b, b, new Set());
    await assert.rejects(caughtUp, (e: Error) => e instanceof Waiting && /up to block 99, and B got this one by block 100/.test(e.message));
  });
  it("asks nothing of the LAND index for a wearable", async (t) => {
    const { told, status } = await shows(t, other, 99, { contract: `0x${"cc".repeat(20)}`, tokenId: "7" });
    assert.deepEqual([told instanceof Waiting, status], [false, 0]);
  });
});

describe("My items", () => {
  const opened = async (contract: string, shelf?: string) => {
    let at = "";
    const tile = { first: () => tile, waitFor: async () => {}, scrollIntoViewIfNeeded: async () => {} };
    const page = { goto: async (url: string) => void (at = url), locator: () => tile };
    await inMyItems({ sites: "https://shop.example" } as never, { wait: async (_: string, ready: () => Promise<unknown>) => ready() } as never, { name: "A", page } as unknown as Person, [{ contract, tokenId: "1" } as Token], shelf);
    return at.slice("https://shop.example/shop/my-items".length);
  };
  it("opens on what the token is, since it starts with the wearables", async () => {
    assert.equal(await opened("0x0a"), "");
    assert.equal(await opened(SEPOLIA_LAND), "?section=land");
    assert.equal(await opened("0x0a", EMOTES), "?section=emotes");
  });
});

describe("an Estate that goes to B and comes back, when a step fails on the way", () => {
  const keys = ["1", "2"].map((n) => `0x${n.repeat(64)}` as const);
  const [A, B] = keys.map((k) => privateKeyToAccount(k).address) as [Hex, Hex];
  /** UC-44e with an Estate that `starts` has. The site tells of each transfer once it has read it, but for those in `silent`, by
   * their order. */
  const play = (t: TestContext, starts: Hex, silent: number[] = []) => {
    let block = 100;
    let read = 100;
    const owners: [number, Hex][] = [[0, starts]];
    const notices: { id: string; to: Hex; block: number }[] = [];
    const receipts = new Map<string, object>();
    let moves = 0;
    const moved = (from: Hex, to: Hex, hash: string) => {
      block += 10;
      owners.push([block, to]);
      if (!silent.includes(moves++)) notices.push({ id: hash, to, block });
      receipts.set(hash, { status: "success", blockNumber: BigInt(block), logs: [{ address: SEPOLIA_ESTATES, topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to), pad("0x12")], data: "0x" }] });
    };
    const ownerAt = (n: number) => owners.filter(([from]) => from <= n).at(-1)![1];
    const own: string[] = [];
    const person = (name: string, key: Hex, address: Hex) => ({
      name, key, address, relayed: [], relay: [],
      page: { goto: async () => { throw new Error("the page broke"); } },
      wallet: { sent: [] as string[], lost: 0, wanted: [] as object[], reads: [], sendOwn: async () => {
        const hash = `0x${name}own${own.push(name)}`;
        moved(address, address === A ? B : A, hash);
        return hash;
      } },
    });
    const [a, b] = [person("A", keys[0]!, A), person("B", keys[1]!, B)];
    const c = { gas: true, sites: "https://testnet.example.com", price: "1", item: {}, known: new Set<string>(), a, b, chain: {
      chain: { id: 11155111 },
      getBlockNumber: async () => BigInt(block),
      waitForTransactionReceipt: async ({ hash }: { hash: string }) => receipts.get(hash) ?? Promise.reject(new Error("Timed out")),
      readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => (functionName === "ownerOf" ? ownerAt(Number(blockNumber ?? block)) : 5n),
    } } as unknown as Context;
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.includes("land-authz")) return Response.json({ cursor: { foldedBlock: (read = Math.min(block, read + 5)) } });
      if (url.pathname.includes("/bids")) return Response.json({ data: { results: [] } });
      const said = JSON.stringify([...new Headers(init?.headers)]).toLowerCase();
      const mine = notices.filter((n) => n.block <= read && said.includes(n.to.toLowerCase().slice(2)));
      if (url.pathname.includes("notifications")) return Response.json({ notifications: mine.map(({ id }) => ({ id, type: "land_transfer_received", metadata: { tokenId: "18", category: "estate" } })) });
      const [owner, asks] = [ownerAt(read), url.searchParams.get("owner")];
      return Response.json({ data: asks && asks.toLowerCase() !== owner.toLowerCase() ? [] : [{ nft: { contractAddress: SEPOLIA_ESTATES, tokenId: "18", owner: owner.toLowerCase() }, order: null }] });
    });
    const s = { note: () => {}, shot: async () => {}, wait: async (what: string, probe: () => Promise<unknown>) => {
      for (let n = 0; n < 12; n++) {
        const x = await probe();
        if (x !== undefined) return x;
      }
      throw new Error(`timed out: ${what}`);
    } } as never;
    const steps = CASES.find((x) => x.id === "UC-44e")!.steps(c);
    const run = async (name: string | RegExp) => steps.find((x) => (typeof name === "string" ? x.name === name : name.test(x.name)))!.run(s);
    /** Presses Transfer: the window breaks at once, and the wallet's answer comes only later, or never. */
    const breaks = async (x: typeof a, later: boolean | "never") => {
      const hash = `0x${x.name}late`;
      const mined = () => {
        x.wallet.sent.push(hash);
        moved(x.address, x.address === A ? B : A, hash);
      };
      x.page.goto = async () => {
        if (later === false) mined();
        else x.wallet.wanted.push({ answered: later === "never" ? new Promise(() => {}) : new Promise<void>((done) => setTimeout(() => (mined(), done()), 20)) });
        throw new Error("the page broke");
      };
      await assert.rejects(run(new RegExp(`^${x.name} (transfers it|sends it back)`)), /the page broke/);
    };
    return { a, b, c, own, run, breaks, starts: () => steps[0]!.run(s), ends: () => run("A has its Estate back"), shows: () => ownerAt(read), left: () => notices.filter((n) => !c.known.has(n.id)).length };
  };

  it("waits for the site when B's return got out after its window broke, and sends no other", async (t) => {
    const p = play(t, A);
    await p.starts();
    await p.breaks(p.a, false);
    await p.breaks(p.b, true);
    assert.equal(await p.ends(), "A has it");
    assert.deepEqual([p.own, p.shows(), p.left(), p.c.known.size], [[], A, 0, 2]);
  });
  it("gives it back when A's transfer got out late, and takes both notices", async (t) => {
    const p = play(t, A);
    await p.starts();
    await p.breaks(p.a, true);
    assert.equal(await p.ends(), "B had it, and gave it back");
    assert.deepEqual([p.own, p.shows(), p.left(), p.c.known.size], [["B"], A, 0, 2]);
  });
  it("waits for no notice when it never left", async (t) => {
    const p = play(t, A);
    await p.starts();
    await assert.rejects(p.run(/^A transfers it/), /the page broke/);
    assert.equal(await p.ends(), "A has it");
    assert.deepEqual([p.own, p.c.known.size], [[], 0]);
  });
  it("sends nothing more while B's return is unknown", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const p = play(t, A);
    await p.starts();
    await p.breaks(p.a, false);
    await p.breaks(p.b, "never");
    const ends = p.ends();
    setImmediate(() => t.mock.timers.tick(LATE_MS));
    await assert.rejects(ends, /nothing else is sent/);
    assert.deepEqual(p.own, []);
  });
  it("takes the notice of an Estate that B gave first, so it can't pass for the return's", async (t) => {
    const p = play(t, B);
    await p.starts();
    assert.deepEqual([p.own, p.c.known.size], [["B"], 1]);
    await p.breaks(p.a, true);
    await p.ends();
    assert.deepEqual([p.own, p.left(), p.c.known.size], [["B", "B"], 0, 3]);
  });
  it("goes no further while the site hasn't told of that one", async (t) => {
    const p = play(t, B, [0]);
    await assert.rejects(async () => p.starts(), /timed out: A's notification that it got/);
    assert.equal(await p.ends(), "It had none to send");
  });
  it("fails when the return's notice never comes, whoever had it at the start", async (t) => {
    for (const [starts, silent] of [[A, 1], [B, 2]] as const) {
      const p = play(t, starts, [silent]);
      await p.starts();
      await p.breaks(p.a, false);
      await p.breaks(p.b, false);
      await assert.rejects(async () => p.ends(), /timed out: A's notification that it got/);
      t.mock.restoreAll();
    }
  });
});

it("a use case about an Estate's parcels compares them with those it started with", async () => {
  for (const [id, now, says] of [["UC-25b", 5n, null], ["UC-25b", 4n, /it has 4, and it had 5/], ["UC-44e", 5n, null], ["UC-44e", 4n, /it has 4, and it had 5/]] as const) {
    let size = 5n;
    const owner = `0x${"aa".repeat(20)}` as const;
    const x = (name: string) => ({ name, address: owner, wallet: { sent: [], reads: [], lost: 0 } });
    const chain = { chain: { id: 11155111 }, readContract: async ({ functionName }: { functionName: string }) => (functionName === "getEstateSize" ? size : functionName === "ownerOf" ? owner : 1n) };
    const c = { gas: true, sites: "https://testnet.example.com", price: "1", item: {}, known: new Set(), a: x("A"), b: x("B"), chain } as unknown as Context;
    const steps = CASES.find((s) => s.id === id)!.steps(c);
    const run = async (name: string) => steps.find((s) => s.name === name)!.run({} as never);
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => Response.json(url.includes("/bids") ? { data: { results: [] } } : { data: [{ nft: { contractAddress: SEPOLIA_ESTATES, tokenId: "18", owner }, order: null }] })) as never;
    try {
      await steps[0]!.run({} as never);
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(await run("It has parcels"), "It has 5", id);
    size = now;
    if (says) await assert.rejects(run("It still has all of its parcels"), says, id);
    else assert.equal(await run("It still has all of its parcels"), "It has 5", id);
  }
});
