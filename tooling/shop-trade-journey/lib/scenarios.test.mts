import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { CASES } from "./cases.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND } from "./contracts.mts";
import { Held, Waiting } from "./evidence.mts";
import { SEPOLIA } from "./places.mts";
import { eachOf, EMOTES, hearsOfLand, inMyItems, onPaper, SCENARIOS, shownAsOwner, siteCaughtUp, startsBlocked, useCaseOf, type Context, type Person } from "./scenarios.mts";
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
    assert.deepEqual(waiting.map((s) => s.id), ["UC-01b", "UC-02d", "UC-11e", "UC-12f", "UC-18b", "UC-19c", "UC-21c"]);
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
    ]);
  });
  it("wait for the notice of every LAND that arrives", () => {
    const told = sending.flatMap((s) => onPaper(s, true).filter((x) => x.name.endsWith("it received the land")).map((x) => `${s.id} ${x.actor}`));
    assert.deepEqual(told, ["UC-25a B", "UC-25b B", "UC-25c B", "UC-27a B", "UC-30a A", "UC-31a B", "UC-44e B", "UC-44e A"]);
  });
  it("turn on the permission to rent a LAND out again, which an earlier batch may have put back to off", () => {
    const names = (sends: boolean) => onPaper(CASES.find((s) => s.id === "UC-30b")!, sends).map((x) => x.name);
    const on = "A lets the Rentals contract use its LAND";
    assert.deepEqual([names(true).indexOf(on), names(false).indexOf(on)], [1, -1]);
  });
  it("wait when neither A nor B has a free LAND or Estate, for what starts with one", async (t) => {
    const [a, b] = [`0x${"aa".repeat(20)}`, `0x${"bb".repeat(20)}`] as const;
    let lands: { owner: string; tokenId: string; order?: object }[] = [];
    let offers: string[] = [];
    let silent = "";
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const q = new URL(url).searchParams;
      if (silent && url.includes(silent)) return new Response(null, { status: 503 });
      if (url.includes("/bids?")) return Response.json({ data: { results: offers.includes(q.get("tokenId")!) ? [{ id: "1" }] : [] } });
      return Response.json({ data: lands.filter((l) => l.owner === q.get("owner")).map(({ order, ...nft }) => ({ nft, order })) });
    });
    const asks = (id: string, gas = true) => CASES.find((s) => s.id === id)!.pending!("https://testnet.example.com", { gas, a, b });
    const starts = sending.filter((s) => s.on === SEPOLIA && s.id !== "UC-25b" && onPaper(s, true).some((x) => /^A holds (a LAND|an Estate) that isn't on sale$/.test(x.name))).map((s) => s.id);
    assert.deepEqual(starts, ["UC-25a", "UC-25c", "UC-26a", "UC-26b", "UC-26c", "UC-27a", "UC-27b", "UC-28a", "UC-28b", "UC-28c", "UC-29a", "UC-29b", "UC-31a", "UC-44d", "UC-44e"]);
    assert.deepEqual(CASES.filter((s) => s.mayBeFreed).map((s) => s.id), starts);
    for (const id of starts) assert.deepEqual([(await asks(id))!.startsWith(`${id.startsWith("UC-44") ? "an Estate" : "a LAND"} of A's or B's`), await asks(id, false)], [true, null], id);
    for (const owner of [a, b]) {
      [lands, offers] = [[{ owner, tokenId: "1" }], []];
      assert.equal(await asks("UC-31a"), null);
      offers = ["1"];
      assert.ok(await asks("UC-31a"));
      [lands, offers] = [[{ owner, tokenId: "1", order: {} }], []];
      assert.ok(await asks("UC-31a"));
    }
    // A Shop that doesn't answer is no wallet without a LAND: that would leave out what was asked for, and call it well done.
    [lands] = [[{ owner: a, tokenId: "1" }]];
    for (silent of ["/nfts?", "/bids?"]) await assert.rejects(asks("UC-31a"), /the Shop doesn't say/);
  });
  it("wait for what is their own, where that is no free LAND", async (t) => {
    const at = { gas: true, a: `0x${"aa".repeat(20)}`, b: `0x${"bb".repeat(20)}` } as const;
    const waits = (id: string) => CASES.find((s) => s.id === id)!.pending!("https://testnet.example.com", at);
    // Neither A nor B holds a LAND or has rented one out, and the Estate registry has no fingerprint.
    t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.includes("/rpc/") ? { error: { message: "execution reverted" } } : url.includes("rentals-listings") ? { data: { results: [] } } : { data: [] }));
    assert.match((await waits("UC-25b"))!, /Estate registry/);
    for (const id of ["UC-30a", "UC-30b"]) assert.match((await waits(id))!, /a day apart/);
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: { results: [{ tokenId: "1", startedAt: Date.now() - 2 * 86_400_000, rentedDays: 1 }] } }));
    for (const id of ["UC-30a", "UC-30b"]) assert.equal(await waits(id), null);
  });
  it("are all the ones with something to send, except Credits with MANA, which only runs without gas, what a card pays for, an offer on someone else's item, and an account by email, which has no funds", () => {
    assert.deepEqual(CASES.filter((s) => !s.sends && !s.email && onPaper(s).some((x) => x.stops)).map((s) => s.id), ["UC-03a", "UC-04b", "UC-07f", "UC-16c", "UC-43a", "UC-44a"]);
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
    for (const s of CASES.filter((c) => !startsBlocked(c))) assert.ok(s.roles.a ?? s.roles.b, s.id);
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
  it("waits while the site hasn't read that far, or doesn't say how far", async (t) => {
    for (const [read, says] of [[99, /up to block 99, and B got this one by block 100/], [null, /up to no block that it says/], [undefined, /up to no block that it says/]] as const) {
      const { told } = await shows(t, other, read);
      assert.ok(told instanceof Waiting);
      assert.match(told.message, says);
    }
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

describe("an Estate that changed hands", () => {
  const [a, b] = ["aa", "bb"].map((x, n) => ({ name: "AB"[n], key: `0x${"12"[n]!.repeat(64)}`, address: `0x${x.repeat(20)}` })) as unknown as [Person, Person];
  const estate: Token = { contract: SEPOLIA_ESTATES, tokenId: "18" };
  const got = (id: string, tokenId = "18") => ({ id, type: "land_transfer_received", metadata: { tokenId, category: "estate" } });
  const waits = { wait: async (what: string, probe: () => Promise<unknown>) => {
    for (let n = 0; n < 5; n++) {
      const x = await probe();
      if (x !== undefined) return x;
    }
    throw new Error(`timed out: ${what}`);
  } } as never;
  const context = (known: string[] = []) => ({ sites: "https://testnet.example.com", known: new Set(known), chain: { getBlockNumber: async () => 100n } }) as unknown as Context;
  /** The site at `read` first, and at one more block each time that it is asked. */
  const site = (t: TestContext, read: number, notices: object[]) => {
    const asked: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string | URL) => {
      const { pathname } = new URL(url);
      asked.push(pathname);
      if (pathname.includes("land-authz")) return Response.json({ cursor: { foldedBlock: read++ } });
      return Response.json(pathname.includes("notifications") ? { notifications: notices } : { data: [{ nft: { name: "", owner: a.address }, order: null }] });
    });
    return asked;
  };
  it("leaves no notice of it for a later use case, and touches no other", async (t) => {
    site(t, 100, [got("setup"), got("return"), got("other", "19")]);
    const c = context();
    await hearsOfLand(c, waits, a, estate);
    assert.deepEqual([...c.known], ["setup", "return"]);
    await assert.rejects(hearsOfLand(c, waits, a, estate), /timed out: A's notification that it got/);
  });
  it("asks for no notice of anything else", async (t) => {
    const asked = site(t, 100, []);
    await hearsOfLand(context(), waits, a, { contract: `0x${"cc".repeat(20)}`, tokenId: "1" });
    assert.deepEqual(asked, []);
  });
  it("is back only once the site has read that far, even if it names the owner before", async (t) => {
    const asked = site(t, 98, [got("return")]);
    const c = context();
    await siteCaughtUp(c, waits, estate, a, [a]);
    assert.deepEqual([asked.filter((p) => p.includes("land-authz")).length, [...c.known]], [3, ["return"]]);
    site(t, 10, [got("return")]);
    await assert.rejects(siteCaughtUp(context(), waits, estate, a, [a, b]), /up to block 100/);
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
