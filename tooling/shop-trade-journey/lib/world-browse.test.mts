import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { flowsOf } from "./levels.mts";
import { AMOY } from "./places.mts";
import type { StepTools } from "./evidence.mts";
import { onPaper, type Context } from "./scenarios.mts";
import { alreadyWorn, correctWebItem, isWorn, urnOf, wearState, type Preview } from "./world-browse.mts";

test("IW-11 shows Wearables before choosing All and returns to Wearables later", async () => {
  const events: string[] = [];
  const cards = {
    first: () => cards, or: () => cards, waitFor: async () => {},
    evaluateAll: async () => events.push("cards"),
  };
  const shop = {
    getByRole(role: string, options: { name: string; exact: boolean }) {
      assert.equal(role, "tab");
      assert.ok(options.exact);
      return { click: async () => events.push(options.name) };
    },
    locator(selector: string) {
      events.push(selector);
      return { waitFor: async () => {}, locator: () => cards, getByText: () => ({ isVisible: () => false }) };
    },
  };
  const sites = "https://shop.example";
  const main = {};
  const frame = {
    url: () => sites + "/play/app.html", parentFrame: () => main,
    getByRole: (role: string) => role === "dialog" ? shop : { waitFor: async () => {}, click: async () => events.push("Shop") },
  };
  const page = { on() {}, goto() {}, mainFrame: () => main, frames: () => [frame] };
  const wait: StepTools["wait"] = async (_, read) => (await read())!;
  const tools = { wait } as StepTools;
  const steps = CASES.find(row => row.id === "IW-11")!.steps({ sites, a: { page, wallet: { wanted: [] } } } as unknown as Context);
  await steps[0]!.run(tools);
  assert.deepEqual(events.splice(0), ["Shop", 'section[aria-label="Wearables"]', "cards"]);
  await steps[1]!.run(tools);
  assert.deepEqual(events.splice(0), ["All", 'section[aria-label="Shop home"]', "cards"]);
  await steps.slice(2).find(step => step.name === "A opens Wearables")!.run(tools);
  assert.deepEqual(events, ["Wearables", 'section[aria-label="Wearables"]', "cards"]);
});

test("IW-11 skips A's own wearable, waits for selection to dress the preview, takes it off and tries it on again", async () => {
  const sites = "https://shop.example";
  const events: string[] = [];
  const items = ["1", "2"].map(itemId => ({ itemId, name: "Hat " + itemId, category: "wearable", contractAddress: AMOY.mana,
    chainId: AMOY.chain.id, priceCredits: 1, manaWei: "1", listingType: "primary", acquisition: "store", available: 2 }));
  const urn = (id: string) => urnOf({ contract: AMOY.mana, itemId: id });
  let worn = false, drawing = 0;
  const dress = (action: string, on: boolean) => { events.push(action); worn = on; drawing = 2; };
  const button = {
    first: () => button, last: () => button, waitFor() {}, getAttribute: () => "1 Credits",
  };
  const panel = {
    filter: () => panel, getAttribute: () => "rare", getByText: () => button, getByTitle: () => button,
    getByRole: (_: string, { name }: { name: string | RegExp }) => name === "Close item" ? { click: () => events.push("close") } : button,
    waitFor() {},
  };
  const tile = {
    hover() {}, getAttribute: () => "rare",
    getByRole(_: string, { name }: { name: RegExp }) {
      const action = worn ? "TAKE OFF" : "TRY ON";
      assert.match(action, name);
      return { waitFor: () => events.push("show " + action), click: () => dress(action, !worn) };
    },
  };
  const cards = {
    first: () => cards, or: () => cards, waitFor() {}, evaluateAll() {}, filter: ({ has }: { has: string }) => has === "selected" ? tile : cards,
    all: () => items.map(item => ({
      locator: () => ({ textContent: () => item.name, click: () => dress("select " + item.name, true) }),
      getByTitle: () => button, evaluate: () => "",
    })),
  };
  const section = { locator: () => cards, getByText: () => ({ isVisible: () => false }) };
  const shop = { ...section, locator: (selector: string) => selector === "aside" ? panel : selector.startsWith("section") ? section : cards };
  const main = {};
  const frame = {
    url: () => sites + "/play/app.html", parentFrame: () => main, getByTitle: () => "price", locator: () => "selected",
    getByRole: (role: string) => role === "dialog" ? shop : { waitFor() {}, click() {} },
    evaluate() {
      const rendered = drawing === 2 ? !worn : worn;
      if (drawing) drawing--;
      return [{ kind: "player", selected: { wearables: [urn("1")] }, rendered: null },
        { kind: "preview", selected: { wearables: worn ? [urn("2")] : [] },
          rendered: { processed: true, wearables: rendered ? [{ urn: urn("2") }] : [] } }];
    },
  };
  const page = { goto() {}, mainFrame: () => main, frames: () => [frame],
    on(_: string, observe: (response: unknown) => void) {
      observe({ url: () => sites + "/shop-api/v3/catalog/unified", ok: () => true, json: async () => ({ data: items }) });
    },
  };
  const wait: StepTools["wait"] = async (_, read) => {
    const result = await read() ?? await read();
    assert.ok(result);
    return result;
  };
  const notes: string[] = [];
  const tools = { wait, note: text => { notes.push(text); } } as StepTools;
  const steps = CASES.find(row => row.id === "IW-11")!.steps({ sites, a: { page, wallet: { wanted: [] } } } as unknown as Context);
  await steps[0]!.run(tools);
  let index = steps.findIndex(step => step.name === "A opens Wearables");
  for (const expected of [["select Hat 2", "show TAKE OFF"], ["TAKE OFF", "show TRY ON"], ["TRY ON", "show TAKE OFF"], ["close"]]) {
    await steps[++index]!.run(tools);
    assert.equal(drawing, 0);
    assert.deepEqual(events.splice(0), expected);
  }
  assert.ok(notes.includes("Waiting for preview 1 rendered only"));
});

test("a copy adds exactly one decimal token number to the item URN", () => {
  const item = { contract: AMOY.mana, itemId: "4" };
  const urn = urnOf(item);
  const look = (suffix: string): Preview[] => [{
    kind: "preview", selected: { wearables: [urn + suffix] },
    rendered: { processed: true, wearables: [{ urn: urn + suffix }] },
  }];
  for (const suffix of ["", ":0", ":123456789012345678901234567890"]) {
    assert.equal(alreadyWorn(look(suffix), item), true);
    assert.equal(isWorn(look(suffix), item), true);
  }
  for (const suffix of [":", ":abc", ":1a", ":1:2", ":1:", ":-1", ":1.5", ": 3", ":2\n"]) {
    assert.equal(alreadyWorn(look(suffix), item), false, suffix);
    assert.equal(isWorn(look(suffix), item), false, suffix);
  }
});

test("the avatar must render the selected wearable in the preview", () => {
  const item = { contract: AMOY.mana, itemId: "4" };
  const urn = "urn:decentraland:amoy:collections-v2:" + item.contract + ":4";
  const report: Preview = { kind: "preview", selected: { wearables: [urn] }, rendered: { processed: true, wearables: [{ urn }] } };
  const empty: Preview = { kind: "preview", selected: { wearables: [] }, rendered: { processed: true, wearables: [] } };
  const player = { ...empty, kind: "player" };
  const drawing = { ...empty, rendered: { ...empty.rendered!, processed: false } };
  for (const reports of [[player, empty, report], [report, empty, player], [empty, drawing, report], [report, empty, drawing]])
    assert.equal(isWorn(reports, item), true);
  assert.deepEqual(wearState([player, empty, drawing, { ...empty, selected: report.selected }], item).waiting,
    ["preview 2 still drawing", "preview 3 selected only"]);
  assert.equal(isWorn([empty, empty], item), false);
  assert.equal(isWorn([empty, empty, empty, { ...report, kind: "player" }], item), false);
  for (const reports of [[], [empty, drawing], [drawing, empty], [empty, { ...report, rendered: null }],
    [empty, { ...empty, selected: report.selected }], [{ ...empty, rendered: report.rendered }, empty]])
    assert.equal(isWorn(reports, item), undefined);
  assert.equal(isWorn([report], item), true);
  assert.equal(isWorn([report], { ...item, itemId: "40" }), false);
  // The Backpack selects the copy it equips, and the engine draws the item.
  const copy = { ...report, selected: { wearables: [urn + ":1"] } };
  assert.equal(isWorn([empty, copy], item), true);
  assert.equal(isWorn([empty, copy], { ...item, itemId: "40" }), false);
  assert.equal(isWorn([{ ...copy, selected: { wearables: [urn + "0:1"] } }], item), undefined);
  assert.equal(isWorn([{ ...report, kind: "player" }], item), undefined);
  assert.equal(isWorn([{ ...report, rendered: null }], item), undefined);
  assert.equal(isWorn([{ ...report, rendered: { processed: true, wearables: [] } }], item), undefined);
});

test("only the local IW-11 adds the MANA resale after the existing View step", () => {
  const row = CASES.find(s => s.id === "IW-11")!;
  const steps = (worldLocal: boolean) => row.steps({ a: {}, sites: "https://127.0.0.1", worldLocal } as Context);
  const local = steps(true), deployed = steps(false);
  assert.deepEqual(local.slice(0, -1).map(s => s.name), deployed.map(s => s.name));
  assert.match(deployed.at(-1)!.name, /Not for sale.*View.*Listings/);
  assert.match(local.at(-1)!.name, /Not for sale.*View.*Listings.*MANA/);
  assert.ok(!local.at(-1)!.asks && !local.at(-1)!.stops);
});

test("the local wearable needs an unlisted original and a real MANA price in its copy listings", async t => {
  const { manaResale } = await import("./world-browse.mts");
  const sites = "https://127.0.0.1";
  const seed = { category: "wearable", contractAddress: AMOY.mana, itemId: "3", name: "Epic 01", chainId: AMOY.chain.id,
    listingType: "secondary", manaWei: "1000000000000000000" };
  let item = seed, primary = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.origin, sites);
    assert.equal(init.redirect, "error");
    assert.equal(u.pathname, "/shop-api/v3/catalog/unified");
    if (u.searchParams.get("listingType") === "primary")
      return Response.json({ data: primary ? [{ ...seed, listingType: "primary" }] : [] });
    assert.equal(u.searchParams.get("includeLegacySecondary"), "true");
    return Response.json({ data: u.searchParams.get("skip") === "0" ? [item] : [] });
  });
  assert.equal((await manaResale(sites)).price, "1 MANA");
  for (const change of [{ manaWei: "" }, { manaWei: "0" }, { category: "emote" }, { chainId: 1 }, { itemId: "" }]) {
    item = { ...seed, ...change };
    await assert.rejects(manaResale(sites), /Epic 01/);
  }
  item = seed;
  primary = true;
  await assert.rejects(manaResale(sites), /Epic 01/);
});

test("in-world resale View must open that same item on this site", () => {
  const url = "https://shop.example/shop/item/collection/1";
  assert.ok(correctWebItem(url + "?from=world", url));
  for (const other of [url + "0", url.replace("item", "token"), url.replace("shop.", "other.")]) assert.ok(!correctWebItem(other, url));
  const row = CASES.find(s => s.id === "IW-11")!;
  assert.ok(row.inWorld && row.unfilmed && !row.sends);
  assert.deepEqual(flowsOf(row), ["world"]);
  assert.ok(onPaper(row).every(s => s.actor === "A" && !s.stops && !s.asks));
});
