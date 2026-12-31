import assert from "node:assert/strict";
import { test } from "node:test";
import { boughtCard, judge, listsLate, noList, readsSaid, seesBought, SEEN_MS, withoutItem } from "./world-bought.mts";

const pending = "NEW", listed = "NEWx1EQUIP";

test("a card just bought is NEW and offers nothing. One the server lists offers Equip", () => {
  assert.deepEqual(boughtCard(pending), { isNew: true, action: false });
  assert.deepEqual(boughtCard(listed), { isNew: true, action: true });
  assert.deepEqual(boughtCard("EQUIP"), { isNew: false, action: true });
  assert.deepEqual(boughtCard(listed, true), { isNew: true, action: false }, "its Equip is still loading");
});

test("only a card that is NEW before the server lists it counts as shown at once", () => {
  assert.equal(judge(boughtCard(pending), false, 100), "seen");
  assert.equal(judge(undefined, false, SEEN_MS - 1), undefined);
  assert.match(judge(undefined, false, SEEN_MS)!, /didn't show the item/);
  assert.match(judge(boughtCard("EQUIP"), true, SEEN_MS)!, /wasn't marked NEW/);
  assert.match(judge(boughtCard(listed), false, 100)!, /can't tell/);
  assert.equal(judge(boughtCard(listed), true, 100), "seen");
});

/** The Backpack over time: what the item's card says from each moment on. */
async function backpack(says: [from: number, words: string | undefined][], owned = false, unjudged?: () => string | undefined, held = true) {
  let clock = 0;
  const notes: string[] = [];
  const words = () => says.filter(([from]) => from <= clock).at(-1)?.[1];
  const tile = { count: async () => { clock += 100; return words() === undefined ? 0 : 1; }, first: () => ({ evaluate: async () => ({ words: words()!.replace("loading ", ""), busy: words()!.startsWith("loading") }) }) };
  const tools = { note: (text: string) => notes.push(text), shot: async () => {},
    wait: async (_: string, probe: () => Promise<unknown>) => { for (let i = 0; i < 9; i++) { const got = await probe(); if (got) return got; clock += 5_000; } throw new Error("never listed"); } };
  const result = await seesBought(tools as never, tile as never, async () => {}, { owned, held, guard() {}, ...(unjudged ? { unjudged } : {}) }, () => clock, async () => {}).then(said => ({ said }), (error: Error) => ({ error: error.message }));
  return { ...result, notes };
}

test("both moments are timed from the press", async () => {
  const { said, notes } = await backpack([[0, undefined], [400, pending], [6000, listed]]) as { said: string; notes: string[] };
  assert.equal(said, "NEW after 0.4 s, Equip after 6.0 s");
  assert.equal(notes.length, 2);
});

test("an Equip that is still loading isn't one that can be used", async () => {
  const { said } = await backpack([[0, "loading " + listed], [6000, listed]]) as { said: string };
  assert.equal(said, "NEW after 0.1 s, Equip after 6.0 s");
});

test("Equip is looked for all the time, so a wait's own pauses don't count as the Shop's", async () => {
  const { said } = await backpack([[0, pending], [9_100, listed]]) as { said: string };
  assert.equal(said, "NEW after 0.1 s, Equip after 9.1 s");
});

test("a server that lists the item at once fails only where the test keeps it off the list", async () => {
  assert.match((await backpack([[0, listed]]) as { error: string }).error, /can't tell/);
  const { said, notes } = await backpack([[0, listed]], false, undefined, false) as { said: string; notes: string[] };
  assert.equal(said, "NEW after 0.1 s, Equip after 0.2 s");
  assert.match(notes[0]!, /^The item was already listed .*can't tell/);
  assert.match((await backpack([[0, undefined], [7000, listed]], false, undefined, false) as { error: string }).error, /within 2.0 s/);
});

test("a card that only shows once listed fails, and says when that was", async () => {
  const { error, notes } = await backpack([[0, undefined], [7000, listed]]) as { error: string; notes: string[] };
  assert.match(error, /within 2.0 s/);
  assert.deepEqual(notes, ["Equip offered 7.0 s after Go to backpack"]);
});

test("a card that never gets Equip fails", async () => {
  assert.match((await backpack([[0, pending]]) as { error: string }).error, /never listed/);
});

const contract = "0x" + "ab".repeat(20), urn = "urn:decentraland:amoy:collections-v2:" + contract + ":1";

test("only the bought item leaves the list, with or without a token id", () => {
  const list = { elements: [{ urn }, { urn: urn + ":7" }, { urn: urn + "2" }, { urn: "urn:other" }], totalAmount: 9 };
  const { list: kept, left } = withoutItem(list, contract.toUpperCase().replace("0X", "0x"), "1");
  assert.equal(left, 2);
  assert.deepEqual(kept, { elements: [{ urn: urn + "2" }, { urn: "urn:other" }], totalAmount: 7 });
  assert.equal(withoutItem({ elements: [] }, contract, "1").left, 0);
});

test("the item is off A's list until the moment given, and then the server's own answer goes through", async () => {
  let match!: (url: URL) => boolean, handle!: (route: unknown) => Promise<void>, clock = 0;
  const context = { route: async (m: typeof match, h: typeof handle) => { match = m; handle = h; } };
  const seen = await listsLate(context as never, "0xAA", { contract, itemId: "1" }, () => 1000, () => clock);
  assert.ok(match(new URL("https://x.test/lambdas/explorer/0xaa/emotes?pageNum=1")));
  assert.ok(!match(new URL("https://x.test/lambdas/explorer/0xbb/emotes")));
  const answered: unknown[] = [];
  const route = { request: () => ({ method: () => "GET", url: () => "https://x.test/explorer/0xaa/emotes?pageNum=1" }), fetch: async () => ({ ok: () => true, json: async () => ({ elements: [{ urn }], totalAmount: 1 }) }),
    fulfill: async (o: { json?: unknown }) => { clock += 100; answered.push(o.json ?? "server"); }, continue: async () => { answered.push("server"); }, abort: async () => { answered.push("cut"); } };
  await handle(route);
  clock = 1000;
  await handle(route);
  assert.deepEqual(answered, [{ elements: [], totalAmount: 0 }, "server"]);
  assert.equal(seen.answers, 1);
  assert.equal(readsSaid(seen.reads, 0), "Lists the Backpack read after Go to backpack: emotes at 0.0 s, answered at 0.1 s with the item, which the test took out; emotes at 1.0 s, answered at 1.1 s with the item");
  assert.match(readsSaid(seen.reads, 5000), /read no list/);
  // A failure after the hold isn't the test's own, and the report still tells of it.
  await handle({ ...route, fetch: async () => ({ ok: () => false, status: () => 503 }) });
  assert.equal(seen.failed, undefined);
  assert.equal(readsSaid(seen.reads, 1100), "Lists the Backpack read after Go to backpack: emotes at 0.0 s, answered at 0.1 s with HTTP 503");
});

test("a server without the list is the test's failure and not the Shop's", async () => {
  let handle!: (route: unknown) => Promise<void>;
  const seen = await listsLate({ route: async (_: unknown, h: typeof handle) => { handle = h; } } as never, "0xAA", { contract, itemId: "1" }, () => Infinity);
  assert.match(noList(seen)!, /didn't see/);
  await handle({ request: () => ({ method: () => "GET", url: () => "https://x.test/explorer/0xaa/emotes" }), fetch: async () => ({ ok: () => false, status: () => 404 }), fulfill: async () => {}, abort: async () => {} });
  assert.match(noList(seen)!, /HTTP 404/);
  for (const says of [[[0, undefined]], [[0, undefined], [7000, listed]]] as [number, string | undefined][][])
    assert.match((await backpack(says, false, () => noList(seen)) as { error: string }).error, /test itself.*HTTP 404/);
  assert.equal(noList({ answers: 1, failed: "HTTP 503" }), undefined);
  assert.equal(noList(undefined), undefined);
});
