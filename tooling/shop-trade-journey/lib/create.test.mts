import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { AMOY_MANA } from "./contracts.mts";
import { add, addsItem, seedModel, asksToPublish, hasArrived, isInReview, isPublished, onSale, readsAnswers, takesFurther, type Facts } from "./create.mts";
import { manaAnswer } from "./stage.mts";

it("uploads each seed model with its own category and common rarity", async () => {
  for (const emote of [false, true]) {
    const picked: string[] = [];
    const item = { name: emote ? "Emote not on sale" : "Hat not on sale", emote };
    const file = seedModel(item);
    assert.ok(file.pathname.endsWith("/fixtures/files/" + (emote ? "emote.glb" : "hat.glb")));
    const model = Buffer.from([1, 2]);
    const locator = (id: string) => ({
      setInputFiles: async (upload: { buffer: Buffer; name: string }) => {
        assert.equal(upload.buffer, model);
        assert.equal(upload.name, item.name + ".glb");
      },
      fill: async (name: string) => assert.equal(name, item.name),
      click: async () => picked.push(id), isVisible: async () => true, waitFor: async () => {},
      filter() { return this; }, getByText() { return this; },
    });
    const page = { getByTestId: locator, getByText: locator, locator } as unknown as Page;
    await addsItem(page, item, model, { shot: async () => {} });
    assert.deepEqual(picked.slice(0, 2), ["item-category-option-" + (emote ? "greetings" : "hat"), "item-rarity-option-common"]);
  }
});

describe("what the site says of a collection", () => {
  const none = (): Facts => ({ items: new Map() });
  it("takes its contract, and the number of each item that has one", () => {
    const facts = none();
    add(facts, { data: { contract_address: "0xABCDEF0000000000000000000000000000000001" } });
    add(facts, { data: { results: [{ name: "Hat", blockchain_item_id: "0" }, { name: "Cap", blockchain_item_id: null }] } }, "items");
    assert.equal(facts.contract, "0xabcdef0000000000000000000000000000000001");
    assert.deepEqual([...facts.items], [["Hat", "0"]]);
  });
  it("reads a bare list too", () => {
    const facts = none();
    add(facts, { data: [{ name: "Hat", blockchain_item_id: "3" }] }, "items");
    assert.equal(facts.items.get("Hat"), "3");
  });
  it("keeps what it had when an answer says nothing", () => {
    const facts: Facts = { contract: "0x1", items: new Map([["Hat", "0"]]) };
    for (const body of [null, {}, { data: null }, { data: { contract_address: null } }]) for (const part of ["items", "curation", undefined] as const) add(facts, body, part);
    assert.deepEqual([facts.contract, facts.items.size, facts.review], ["0x1", 1, undefined]);
  });
});

describe("readsAnswers", () => {
  const [ONE, OTHER] = ["1", "2"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`) as [string, string];
  /** A page that gets `answers`, and what they say of each collection. */
  const after = async (...answers: { path: string; data?: unknown; method?: string; ok?: boolean }[]) => {
    let hears!: (r: unknown) => void;
    const of = readsAnswers({ on: (_: string, heard: typeof hears) => void (hears = heard) } as unknown as Page);
    for (const { path, data, method = "GET", ok = true } of answers) hears({ url: () => `https://testnet.example.com/builder-api/v1${path}`, ok: () => ok, request: () => ({ method: () => method }), json: async () => ({ data }) });
    await new Promise((done) => setImmediate(done));
    return of;
  };
  it("keeps each collection's own items, which the list asks for too", async () => {
    const of = await after({ path: `/collections/${ONE}/items`, data: [{ name: "Hat", blockchain_item_id: "0" }] }, { path: `/collections/${OTHER}/items?page=1&limit=4`, data: [{ name: "Cap", blockchain_item_id: "0" }] });
    assert.deepEqual([[...of(ONE).items.keys()], [...of(OTHER).items.keys()]], [["Hat"], ["Cap"]]);
  });
  it("tells that a review was asked for, and that the terms were taken, only once they were", async () => {
    const path = `/collections/${ONE}`;
    const before = (await after({ path: `${path}/curation`, data: null }, { path: `${path}/tos`, method: "POST", ok: false }))(ONE);
    assert.deepEqual([before.review, before.terms], [undefined, undefined]);
    assert.equal((await after({ path: `${path}/tos` }))(ONE).terms, undefined, "asking about them isn't taking them");
    const now = (await after({ path: `${path}/curation`, data: { status: "pending" }, method: "POST" }, { path: `${path}/tos`, method: "POST" }))(ONE);
    assert.deepEqual([now.review, now.terms, now.contract], ["pending", true, undefined]);
  });
});

/** Asks again at once, `times` times at most. */
const patient = (times = 5) => ({
  wait: async <T,>(what: string, probe: () => Promise<T | undefined>): Promise<T> => {
    for (let i = 0; i < times; i++) {
      const found = await probe();
      if (found !== undefined) return found;
    }
    throw new Error(`Timed out: ${what}`);
  },
});
/** Something on a page: it is there or not, and has a status or some words. */
const thing = (o: { there?: boolean; status?: () => string | undefined; words?: string }) => ({
  first() { return this; },
  or: (other: { there: boolean }) => thing({ there: o.there || other.there }),
  there: o.there ?? true,
  waitFor: async () => { if (!(o.there ?? true)) throw new Error("it never came"); },
  isVisible: async () => o.there ?? true,
  click: async () => {},
  getAttribute: async () => o.status?.() ?? null,
  innerText: async () => o.words ?? "",
});

describe("hasArrived", () => {
  /** A page whose collection has the next of `statuses` each time it is opened. */
  const opened = (statuses: string[], offersAnother: boolean) => {
    let at = 0;
    const page = {
      getByTestId: () => ({ getByTestId: () => thing({ status: () => statuses[Math.min(at, statuses.length - 1)] }) }),
      locator: () => thing({ there: offersAnother }),
      waitForTimeout: async () => {},
      reload: async () => void at++,
    } as unknown as Page;
    return { page, times: () => at };
  };
  it("looks again until the site sees the publication, whatever the page offers meanwhile", async () => {
    const { page, times } = opened(["publishing", "publishing", "under_review"], true);
    assert.equal(await hasArrived(page, patient(), 60_000), "under_review");
    assert.equal(times(), 2);
  });
  it("takes the page's offer of another one once the first had its time", async () => {
    assert.equal(await hasArrived(opened(["publishing"], true).page, patient(), 0), "publishing");
    assert.equal(await hasArrived(opened(["publishing", "draft"], true).page, patient(), 60_000), "draft");
  });
  it("doesn't publish again when the page offers no other one", async () => {
    await assert.rejects(hasArrived(opened(["publishing"], false).page, patient(), 0), /Timed out: the site to see it published, or to take another one/);
  });
});

describe("isPublished", () => {
  /** A page whose collection has the next of `statuses` each time it is looked at. */
  const after = (...statuses: string[]) => {
    const page = { getByTestId: (id: string) => (id === "collection-detail-page" ? { getByTestId: () => thing({ status: () => (statuses.length > 1 ? statuses.shift() : statuses[0]) }) } : thing({})) } as unknown as Page;
    return isPublished(page, { ...patient(), screen: async () => {} });
  };
  it("waits until the site sees it published, whatever its page says meanwhile", async () => {
    assert.equal(await after("draft", "publishing", "unknown", "under_review"), "under_review");
    assert.equal(await after("publishing", "published"), "published");
  });
  it("fails when the site never does", async () => {
    await assert.rejects(after("publishing", "draft"), /Timed out: the site to see it published/);
  });
});

describe("takesFurther", () => {
  /** What it does with a collection, in order, and how that ends. */
  const goes = async (from: string, o: { arrives?: string; onChain?: boolean; publishes?: string } = {}) => {
    const did: string[] = [];
    const end = await takesFurther("Hats", from, {
      arrives: async () => (did.push("arrives"), o.arrives!),
      onChain: async () => o.onChain ?? false,
      publishes: async () => (did.push("publishes"), o.publishes!),
      inReview: async () => void did.push("in review"),
      sells: async () => void did.push("sells"),
    }).catch((e: Error) => e.message);
    return [...did, end];
  };
  it("goes by the status that a publication ends with", async () => {
    assert.deepEqual(await goes("draft", { publishes: "under_review" }), ["publishes", "waits"]);
    assert.deepEqual(await goes("draft", { publishes: "published" }), ["publishes", "sells", "done"]);
  });
  it("publishes again only one that never arrived", async () => {
    for (const arrives of ["publishing", "draft"]) assert.deepEqual(await goes("publishing", { arrives, publishes: "under_review" }), ["arrives", "publishes", "waits"]);
    assert.deepEqual(await goes("publishing", { arrives: "under_review" }), ["arrives", "in review", "waits"]);
    assert.deepEqual(await goes("publishing", { arrives: "published" }), ["arrives", "sells", "done"]);
  });
  it("publishes none whose contract is on the chain already", async () => {
    assert.match((await goes("draft", { onChain: true })).join(), /^the site doesn't see it published, and its contract is on the chain already/);
    assert.match((await goes("publishing", { arrives: "publishing", onChain: true })).join(), /^arrives,the site doesn't see it published/);
    assert.deepEqual(await goes("published", { onChain: true }), ["sells", "done"]);
  });
  it("waits for a curator, or sells what is approved, and knows no other status", async () => {
    assert.deepEqual([await goes("under_review"), await goes("published")], [["in review", "waits"], ["sells", "done"]]);
    for (const status of ["rejected", "disabled"]) assert.deepEqual(await goes(status), [`“Hats” is ${status}, and this knows no next step for that`]);
  });
});

describe("isInReview", () => {
  it("waits for the site's own request, and says what is left to do without one", async () => {
    const facts: Facts = { items: new Map() };
    await assert.rejects(isInReview(facts, patient()), /a curator has to be told by hand/);
    facts.review = "pending";
    assert.equal(await isInReview(facts, patient()), true);
  });
});

describe("asksToPublish", () => {
  it("says what the site finds wrong in the items, a warning too", async () => {
    const page = { getByTestId: (id: string) => thing(id === "publish-validation-issues-content" ? { words: "Some items\n have warnings" } : { there: false }), locator: () => thing({}) } as unknown as Page;
    const shots: string[] = [];
    await assert.rejects(asksToPublish(page, "e2e@example.com", { shot: async (caption) => void shots.push(caption) }), /finds something wrong in the items: Some items have warnings$/);
    assert.deepEqual(shots, ["what the site finds wrong in the items"]);
  });
});

describe("onSale", () => {
  const HATS = [{ name: "Hat", credits: 1 }, { name: "Cap" }];
  const IDS = new Map([["Hat", "0"], ["Cap", "1"]]);
  type Listed = { itemId: string | null; priceCredits: number; compareAtCredits?: number | null; source: string };
  /** What it says of a page where each item has that status, and the site's catalogue has `listed`. */
  const read = (statuses: Record<string, string>, listed: Listed[] = [], status = 200) => {
    const answers = [{ path: "/v1/items", body: {} }, { path: "/v3/catalog/unified", body: { data: listed } }].map(({ path, body }) => ({ url: () => `https://testnet.example.com${path}`, ok: () => status === 200, status: () => status, json: async () => body }));
    const page = {
      waitForResponse: async (is: (r: unknown) => boolean) => answers.find(is),
      reload: async () => {},
      getByTestId: () => ({ getByText: (name: string) => name, filter: ({ has }: { has: string }) => ({ getByTestId: () => thing({ status: () => statuses[has] }) }) }),
    } as unknown as Page;
    return onSale(page, HATS, IDS);
  };
  const hat = (o: Partial<Listed> = {}) => ({ itemId: "0", priceCredits: 1, source: "native", ...o });
  it("tells the items on sale for what they should be", async () => {
    assert.deepEqual([...await read({ Hat: "on_sale", Cap: "not_on_sale" }, [hat({ itemId: null, priceCredits: 7 }), hat()])], ["Hat"]);
    assert.deepEqual([...await read({ Hat: "on_sale", Cap: "not_on_sale" }, [hat({ priceCredits: 0.9, compareAtCredits: 1 })])], ["Hat"], "a discount leaves the listing's own price as it was");
    assert.deepEqual([...await read({ Hat: "on_sale", Cap: "not_on_sale" }, [hat({ compareAtCredits: null })])], ["Hat"]);
    assert.deepEqual([...await read({ Hat: "not_on_sale", Cap: "not_on_sale" })], []);
  });
  it("fails at another price, and at one that isn't in Credits", async () => {
    await assert.rejects(read({ Hat: "on_sale", Cap: "not_on_sale" }, [hat({ priceCredits: 10 })]), /“Hat” is on sale with 10 Credits as its price, and it has to be on sale for 1$/);
    for (const listed of [[], [hat({ source: "legacy" })], [hat({ itemId: "1" })]]) await assert.rejects(read({ Hat: "on_sale", Cap: "not_on_sale" }, listed), /“Hat” is on sale with no Credits as its price/);
  });
  it("fails at an item that is sold out, and at one that should be off sale", async () => {
    await assert.rejects(read({ Hat: "sold_out", Cap: "not_on_sale" }), /“Hat” is sold out/);
    await assert.rejects(read({ Hat: "not_on_sale", Cap: "on_sale" }, [hat({ itemId: "1" })]), /“Cap” is on sale with 1 Credits as its price, and it has to be off sale$/);
    await assert.rejects(read({ Hat: "not_on_sale", Cap: "on_sale" }), /“Cap” is on sale with no Credits as its price, and it has to be off sale$/);
  });
  it("doesn't take a page that can't read the listings for one with nothing on sale", async () => {
    await assert.rejects(read({ Hat: "not_on_sale", Cap: "not_on_sale" }, [], 503), /can't read what is on sale: \/v1\/items answered 503/);
  });
});

describe("manaAnswer", () => {
  const [ME, OTHER] = ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"] as [Hex, Hex];
  const call = (to: string, who: Hex, functionName: "balanceOf" = "balanceOf") => ({ id: 7, method: "eth_call", params: [{ to, data: encodeFunctionData({ abi: erc20Abi, functionName, args: [who] }) }] as [{ to: string; data: string }] });
  it("answers what that wallet holds, and nothing else", () => {
    assert.deepEqual(manaAnswer(call(AMOY_MANA, ME), ME, 5n), { jsonrpc: "2.0", id: 7, result: `0x${"5".padStart(64, "0")}` });
    for (const other of [call(AMOY_MANA, OTHER), call(OTHER, ME), { ...call(AMOY_MANA, ME), method: "eth_getBalance" }, null, {}]) assert.equal(manaAnswer(other, ME, 5n), null);
  });
});
