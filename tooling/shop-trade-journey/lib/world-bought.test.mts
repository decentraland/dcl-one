import assert from "node:assert/strict";
import { test } from "node:test";
import { boughtCard, equipsBought, judge, listsLate, noList, readsSaid, SEEN_MS, withoutItem } from "./world-bought.mts";

const plain = "NEW", listed = "NEWx1EQUIP", equipped = "NEWx1UNEQUIP", none = { offers: false, busy: false, equipped: false };

test("a card says whether it is NEW, and what its action is", () => {
  assert.deepEqual(boughtCard(plain), { ...none, isNew: true });
  assert.deepEqual(boughtCard(listed), { ...none, isNew: true, offers: true });
  assert.deepEqual(boughtCard("EQUIP"), { ...none, isNew: false, offers: true });
  assert.deepEqual(boughtCard(listed, true), { ...none, isNew: true, busy: true });
  assert.deepEqual(boughtCard(equipped), { ...none, isNew: true, equipped: true });
});

test("only a card that is NEW in time counts as shown at once", () => {
  assert.equal(judge(boughtCard(plain), 100), "seen");
  assert.equal(judge(boughtCard(listed), 100), "seen", "its Equip can be pressed before the item is listed");
  assert.equal(judge(undefined, SEEN_MS - 1), undefined);
  assert.match(judge(undefined, SEEN_MS)!, /didn't show the item/);
  assert.match(judge(boughtCard("EQUIP"), SEEN_MS)!, /wasn't marked NEW/);
});

type State = string | undefined;
/** The Backpack over time: what the item's card says from each moment on, and `pressed` since Equip was pressed. "loading"
 * before the words: the action is busy. `listedAt`: until then the test keeps the item off the list, and without it the site is a deployed one. */
async function backpack(says: [from: number, words: State][], { unjudged, listedAt, kept, pressed = says.filter(([, w]) => w === listed).map(([from]) => [from, equipped]) }:
  { unjudged?: () => string | undefined; listedAt?: number; kept?: boolean; pressed?: [from: number, words: State][] } = {}) {
  let clock = 0, clicks = 0;
  const notes: string[] = [], shots: string[] = [];
  const at = (list: [number, State][]) => list.filter(([from]) => from <= clock).at(-1)?.[1];
  const words = () => clicks ? at(pressed) ?? at(says) : at(says);
  const card = { evaluate: async () => ({ words: words()!.replace("loading ", ""), busy: words()!.includes("loading") }),
    hover: async () => {}, getByText: () => ({ click: async () => void clicks++ }) };
  const tile = { count: async () => { clock += 100; return words() === undefined ? 0 : 1; }, first: () => card };
  const tools = { note: (text: string) => notes.push(text), shot: async (text: string) => void shots.push(text),
    wait: async (what: string, probe: () => Promise<unknown>) => { const got = await probe(); if (got) return got; throw new Error("no " + what); } };
  const result = await equipsBought(tools as never, tile as never, async () => {}, { ...(listedAt === undefined ? {} : { unlisted: () => clock < listedAt }), ...(kept ? { kept } : {}), guard() {}, ...(unjudged ? { unjudged } : {}) }, () => clock, async () => {}).then(said => ({ said, error: "" }), (error: Error) => ({ said: "", error: error.message }));
  return { ...result, notes, shots, clicks };
}

test("an Equip that is only offered once the item is listed is pressed then", async () => {
  const { said, notes, clicks } = await backpack([[0, undefined], [400, plain], [6000, listed]]);
  assert.equal(said, "NEW after 0.4 s, Equip after 6.0 s, equipped after 6.1 s");
  assert.equal(notes.length, 3);
  assert.equal(clicks, 1);
});

test("an Equip pressed before the item is listed waits, and then equips it with that one press", async () => {
  const { said, shots, clicks, notes } = await backpack([[0, listed]], { pressed: [[0, "loading " + listed], [9_100, equipped]], listedAt: 5_000 });
  assert.equal(said, "NEW after 0.1 s, Equip after 0.2 s, equipped after 9.1 s");
  assert.match(notes[1]!, /^Equip offered/);
  assert.ok(shots.includes("Equip waits for the server to list the item"));
  assert.equal(clicks, 1);
});

test("a pressed Equip that shows no wait, or that is lost, fails", async () => {
  assert.match((await backpack([[0, listed]], { pressed: [], listedAt: 5_000 })).error, /show that it waits/);
  assert.match((await backpack([[0, listed]], { pressed: [[0, "loading " + listed], [6000, listed]], listedAt: 5_000 })).error, /equipped after one press/);
  assert.match((await backpack([[0, listed]], { pressed: [[0, "loading " + listed]], listedAt: 5_000 })).error, /equipped after one press/);
});

test("an item listed as Equip is pressed has no wait to see", async () => {
  const { said, notes } = await backpack([[0, listed]], { pressed: [[0, equipped]], listedAt: 5_000 });
  assert.match(said, /equipped after 0.4 s/);
  assert.ok(notes.some(n => /no wait to see/.test(n)));
});

test("a press made once the item is listed says that its wait wasn't checked", async () => {
  const { said, notes } = await backpack([[0, undefined], [400, plain], [6000, listed]], { listedAt: 5_000 });
  assert.match(said, /equipped after 6.1 s/);
  assert.ok(notes.some(n => /wait wasn't checked/.test(n)));
});

test("a wearable that an avatar can't be without is on when its card offers nothing more", async () => {
  const bare = [[0, "loading " + listed], [6000, plain]] as [number, State][];
  assert.match((await backpack([[0, listed]], { pressed: bare, listedAt: 5_000, kept: true })).said, /equipped after 6.0 s/);
  assert.match((await backpack([[0, listed]], { pressed: bare, listedAt: 5_000 })).error, /equipped after one press/, "an emote's card always offers one or the other");
});

test("a card that only loses its action doesn't count as the server's listing", async () => {
  const { said, notes } = await backpack([[0, listed]], { pressed: [[0, plain]], listedAt: 5_000, kept: true });
  assert.match(said, /equipped after/);
  assert.ok(notes.some(n => /its wait wasn't seen/.test(n)), notes.join());
  assert.ok(!notes.some(n => /The server listed/.test(n)));
});

test("where the server lists the item at once, one press equips it", async () => {
  const { said, notes } = await backpack([[0, listed]]);
  assert.equal(said, "NEW after 0.1 s, Equip after 0.2 s, equipped after 0.3 s");
  assert.equal(notes.length, 3);
});

test("a card that only shows once listed fails, says when that was, and nothing is pressed", async () => {
  const { error, notes, clicks } = await backpack([[0, undefined], [7000, listed]]);
  assert.match(error, /within 2.0 s/);
  assert.deepEqual(notes, ["Equip offered 7.0 s after Go to backpack"]);
  assert.equal(clicks, 0);
});

test("a card that never gets Equip fails", async () => {
  assert.match((await backpack([[0, plain]])).error, /offer Equip/);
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
    assert.match((await backpack(says, { unjudged: () => noList(seen) })).error, /test itself.*HTTP 404/);
  assert.equal(noList({ answers: 1, failed: "HTTP 503" }), undefined);
  assert.equal(noList(undefined), undefined);
});
