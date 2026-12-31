// Drives the site's Create pages: a creator's collections, from an empty draft to its items on sale.
import type { Locator, Page } from "playwright-core";
import { waitUntil } from "../../../library/async/index.ts";
import type { StepTools } from "./evidence.mts";

/** An item to make. `credits`: what to sell it for, or not at all. */
export type NewItem = { name: string; credits?: number; emote?: boolean };
export type NewCollection = { name: string; items: NewItem[] };
/** A collection as its page says it is. */
export type Found = { id: string; status: string };

const PAGE_MS = 60_000;
/** A model is drawn, measured and pictured before its item can be saved. */
const DRAWN_MS = 3 * 60_000;
/** The site reads a publication, or a new seller, from the chain some blocks later. */
const INDEXED_MS = 15 * 60_000;

/** For a page's init script: the contact email is written in these, and no picture or video shows it. */
export const COVER_EMAIL = `addEventListener("DOMContentLoaded", () => {
  const style = document.createElement("style");
  style.textContent = '[data-testid="publish-email-input"],[data-testid="notify"] input{color:transparent!important;background:#8a8494!important}';
  document.head.append(style);
});`;

/** The open collection's page. The list stays on the screen until it is drawn, and each card of it has a status too. */
const detailOf = (page: Page) => page.getByTestId("collection-detail-page");
const statusOf = async (page: Page) => (await detailOf(page).getByTestId("collection-status").first().getAttribute("data-status")) ?? "unknown";
const pressed = async (button: Locator, ms = PAGE_MS) => {
  await button.waitFor({ timeout: ms });
  await button.click({ timeout: ms });
};
const idOf = (page: Page) => new URL(page.url()).pathname.split("/").at(-1)!;
/** An item's row on its collection's page. */
export const rowOf = (page: Page, name: string) => page.getByTestId("item-row").filter({ has: page.getByTestId("item-row-name").getByText(name, { exact: true }) });

/** Opens the collection called `name`, or makes it. */
export async function opensCollection(page: Page, site: string, name: string, see: Pick<StepTools, "shot">): Promise<Found & { made: boolean }> {
  await page.goto(`${site}/create/collections`);
  const some = page.getByTestId("collections-grid");
  const cards = page.getByTestId("collection-card");
  await some.and(page.locator(":has([data-testid=collection-card])")).or(page.getByTestId("collections-empty")).first().waitFor({ timeout: PAGE_MS });
  await see.shot("the creator's collections");
  const mine = cards.filter({ has: page.getByTestId("collection-card-name").getByText(name, { exact: true }) });
  const found = await mine.count();
  if (found > 1) throw new Error(`the creator has ${found} collections called “${name}”`);
  if (found) await mine.click();
  else {
    await pressed(page.getByTestId("new-collection").first());
    await page.getByTestId("collection-name-input").fill(name);
    await see.shot("the name of the new collection");
    await pressed(page.getByTestId("collection-name-submit"));
  }
  await page.waitForURL(/\/create\/collections\/[0-9a-f-]{36}$/, { timeout: PAGE_MS });
  await detailOf(page).getByTestId("collection-status").first().waitFor({ timeout: PAGE_MS });
  return { id: idOf(page), status: await statusOf(page), made: !found };
}

async function picks(page: Page, select: string, value: string): Promise<void> {
  const option = page.getByTestId(`${select}-option-${value}`);
  // The dialog moves while the model is drawn, and a press can land beside the list.
  await waitUntil(async () => {
    if (!(await option.isVisible())) await page.getByTestId(select).click();
    return (await option.waitFor({ timeout: 2_000 }).then(() => true, () => false)) || undefined;
  }, { timeoutMs: PAGE_MS, initialDelayMs: 200, maxDelayMs: 1000, description: `the options of ${select}` });
  await option.click();
}

/** How many there can be of a common item. */
export const COMMON_SUPPLY = 100_000;
export function seedModel(item: NewItem) {
  return new URL("../../creators-e2e/fixtures/files/" + (item.emote ? "emote.glb" : "hat.glb"), import.meta.url);
}

/** Create detects the kind from the model and offers the matching categories. */
export async function addsItem(page: Page, item: NewItem, model: Buffer, see: Pick<StepTools, "shot">): Promise<void> {
  await page.getByTestId("add-items-input").setInputFiles({ name: `${item.name}.glb`, mimeType: "model/gltf-binary", buffer: model });
  await page.getByTestId("draft-form").waitFor({ timeout: DRAWN_MS });
  await page.getByTestId("item-name").fill(item.name);
  await picks(page, "item-category", item.emote ? "greetings" : "hat");
  await picks(page, "item-rarity", "common");
  const finish = page.locator('[data-testid="add-items-finish"]:enabled:not([aria-disabled="true"])');
  await finish.waitFor({ timeout: DRAWN_MS });
  await see.shot(`“${item.name}”, ready to be saved`);
  await finish.click();
  await page.getByTestId("add-items-modal").waitFor({ state: "hidden", timeout: DRAWN_MS });
  await rowOf(page, item.name).waitFor({ timeout: PAGE_MS });
}

/** Goes through the publication's three screens, with MANA, up to the press that asks the wallet. `email`: the contact. It
 * fails when the site finds anything wrong in the items, a warning too: these are made to have none. */
export async function asksToPublish(page: Page, email: string, see: Pick<StepTools, "shot">): Promise<void> {
  // The site checks the items first.
  await pressed(page.locator('[data-testid="publish-collection"]:not([aria-disabled="true"])'), DRAWN_MS);
  const issues = page.getByTestId("publish-validation-issues-content");
  await page.getByTestId("publish-name-step").or(issues).first().waitFor({ timeout: DRAWN_MS });
  if (await issues.isVisible()) {
    await see.shot("what the site finds wrong in the items");
    throw new Error(`the site finds something wrong in the items: ${(await issues.innerText()).replace(/\s+/g, " ").trim()}`);
  }
  await page.getByTestId("publish-name-loading").waitFor({ state: "hidden", timeout: PAGE_MS });
  // The error of a field that can't be written says what was to be written.
  await page.getByTestId("publish-email-input").fill(email).catch(() => Promise.reject(new Error("the contact email could not be written")));
  await page.getByTestId("publish-name-accept").check({ force: true });
  await see.shot("the collection's name, and the contact email");
  await pressed(page.getByTestId("publish-name-confirm"));
  await page.getByTestId("publish-items-step").waitFor({ timeout: PAGE_MS });
  await page.getByTestId("publish-items-accept").check({ force: true });
  await see.shot("the items to publish");
  await pressed(page.getByTestId("publish-items-confirm"));
  await page.getByTestId("publish-payment-step").waitFor({ timeout: PAGE_MS });
  await page.getByTestId("payment-method-mana").click();
  await page.locator('[data-testid="payment-method-mana"][data-selected]').waitFor({ timeout: PAGE_MS });
  await page.getByTestId("publish-terms-accept").check({ force: true });
  await see.shot("the fee, and the terms, accepted");
  await page.locator('[data-testid="publish-submit"]:enabled').click({ timeout: PAGE_MS });
}

/** Once the wallet has agreed: waits until the site sees the collection published, and says how it is then. */
export async function isPublished(page: Page, s: Pick<StepTools, "wait" | "screen">): Promise<string> {
  // The second is the site's when it reviews collections by itself first.
  const done = page.getByTestId("publish-success-done").or(page.getByTestId("reviewing-modal-done")).first();
  await s.wait("the publication to be sent", async () => (await s.screen(done), (await done.isVisible()) || undefined), 5 * 60_000);
  await done.click();
  return s.wait("the site to see it published", async () => {
    const status = await statusOf(page);
    return status === "under_review" || status === "published" ? status : undefined;
  }, INDEXED_MS);
}

/** Waits up to `ms` for a publication that an earlier run sent, and says how the collection is then: still "publishing", or a
 * "draft" again, when it never arrived and the page takes another one. A page that opens then doesn't look again by itself. */
export async function hasArrived(page: Page, s: Pick<StepTools, "wait">, ms = INDEXED_MS): Promise<string> {
  const from = Date.now();
  const again = page.locator('[data-testid="publish-collection"][data-retry]');
  return s.wait("the site to see it published, or to take another one", async () => {
    const status = await statusOf(page);
    if (status !== "publishing") return status;
    // The page offers another one from the start, while the first may still be on its way: both would cost gas, and one fails.
    // It asks the chain first, and a page whose contract is there already offers none.
    if (Date.now() - from >= ms && (await again.waitFor({ timeout: 10_000 }).then(() => true, () => false))) return status;
    await page.waitForTimeout(15_000);
    await page.reload();
    await detailOf(page).getByTestId("collection-status").first().waitFor({ timeout: PAGE_MS });
    return undefined;
  }, ms + 2 * PAGE_MS);
}

/** Waits until the site has asked for the collection's review. It does by itself, some time after the publication, and its
 * page has no button for it. */
export const isInReview = (facts: Facts, s: Pick<StepTools, "wait">) => s.wait("the site to ask for its review. If it never does, a curator has to be told by hand", async () => facts.review === "pending" || undefined, 3 * PAGE_MS);

/** Takes a collection as far as it goes, `from` the status that its page opened with: each step says the status it leaves, or
 * does its part. "waits": a curator has to approve it next. */
export async function takesFurther(name: string, from: string, its: { arrives(): Promise<string>; onChain(): Promise<boolean>; publishes(): Promise<string>; inReview(): Promise<void>; sells(): Promise<void> }): Promise<"waits" | "done"> {
  const opened = from === "publishing" ? await its.arrives() : from;
  const publishes = opened === "draft" || opened === "publishing";
  // Another one at that address would fail, and the relay would pay its gas.
  if (publishes && (await its.onChain())) throw new Error("the site doesn't see it published, and its contract is on the chain already: run this again later");
  const status = publishes ? await its.publishes() : opened;
  if (status === "under_review") {
    // The step that publishes has waited for the review already.
    if (!publishes) await its.inReview();
    return "waits";
  }
  if (status !== "published") throw new Error(`“${name}” is ${status}, and this knows no next step for that`);
  await its.sells();
  return "done";
}

/** Puts an item on sale for its Credits. The first of a collection also lets the Shop sell its items. */
export async function putsOnSale(page: Page, item: NewItem & { credits: number }, s: Pick<StepTools, "wait" | "screen" | "shot">): Promise<void> {
  const status = rowOf(page, item.name).getByTestId("item-sale-status");
  await pressed(status);
  const [enable, form] = [page.getByTestId("enable-sales-confirm"), page.getByTestId("sell-item-form")];
  await enable.or(form).first().waitFor({ timeout: PAGE_MS });
  if (await enable.isVisible()) {
    await s.shot("the Shop asks to sell the collection's items");
    await enable.click();
  }
  await s.wait("the price to be asked for", async () => (await s.screen(form), (await form.isVisible()) || undefined), INDEXED_MS);
  await page.getByTestId("sell-price-input").fill(String(item.credits));
  await s.shot("the price");
  await page.locator('[data-testid="sell-submit"]:enabled').click({ timeout: PAGE_MS });
  const done = page.getByTestId("success-modal-done");
  await s.wait("the listing to be saved", async () => (await s.screen(done), (await done.isVisible()) || undefined), 3 * 60_000);
  await done.click();
  await s.wait("its page to say that it is on sale", async () => ((await status.getAttribute("data-status")) === "on_sale" ? true : undefined), 3 * 60_000);
}

/** Which items of the page are on sale already, as they have to be. It fails at one that is sold out, has another price or
 * should be off sale. `ids`: the number of each in the collection. A page that can't read the listings shows an item as not on
 * sale, and would list it again. */
export async function onSale(page: Page, items: NewItem[], ids: Map<string, string>): Promise<Set<string>> {
  const answers = ["/v1/items", "/v3/catalog/unified"].map((path) => page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(path), { timeout: PAGE_MS }));
  const [listed] = await Promise.all([Promise.all(answers).then(async (all) => {
    const bad = all.find((r) => !r.ok());
    if (bad) throw new Error(`the page can't read what is on sale: ${new URL(bad.url()).pathname} answered ${bad.status()}`);
    return ((await all[1]!.json()) as { data?: { itemId: string | null; priceCredits: number; compareAtCredits?: number | null; source: string }[] }).data ?? [];
  }), page.reload()]);
  const found = await Promise.all(items.map(async ({ name, credits }) => {
    const status = rowOf(page, name).getByTestId("item-sale-status");
    await status.waitFor({ timeout: PAGE_MS });
    const now = await status.getAttribute("data-status");
    if (now === "not_on_sale") return [];
    if (now !== "on_sale") throw new Error(`“${name}” is ${now?.replaceAll("_", " ")}`);
    const row = listed.find((r) => r.source === "native" && r.itemId !== null && r.itemId === ids.get(name));
    // While a discount runs, the first is the listing's own price and the second is what a buyer pays.
    const price = row?.compareAtCredits ?? row?.priceCredits;
    if (price === undefined || price !== credits) throw new Error(`“${name}” is on sale with ${price ?? "no"} Credits as its price, and it has to be ${credits === undefined ? "off sale" : `on sale for ${credits}`}`);
    return [name];
  }));
  return new Set(found.flat());
}

/** What the site's own answers say of a collection: its contract, the number each item has in it, how its review stands, and
 * whether it took the publishing terms while the page was open. */
export type Facts = { contract?: string; items: Map<string, string>; review?: string; terms?: true };
/** Those of each collection, by its id. The list of collections asks for the items of every one. */
export function readsAnswers(page: Page): (id: string) => Facts {
  const all = new Map<string, Facts>();
  const of = (id: string) => all.get(id) ?? all.set(id, { items: new Map() }).get(id)!;
  page.on("response", (response) => {
    const [, id, part] = new URL(response.url()).pathname.match(/\/collections\/([0-9a-f-]{36})(?:\/(items|curation|tos))?$/) ?? [];
    if (!id || !response.ok()) return;
    if (part === "tos") {
      if (response.request().method() === "POST") of(id).terms = true;
    } else response.json().then((body: unknown) => add(of(id), body, part as "items" | "curation" | undefined), () => {});
  });
  return of;
}

/** Adds what one answer says: a collection's own, its items' or its review's. */
export function add(facts: Facts, body: unknown, part?: "items" | "curation"): void {
  const data = (body as { data?: unknown } | null)?.data;
  if (part === "items") {
    const list = Array.isArray(data) ? data : (data as { results?: unknown } | null)?.results;
    for (const { name, blockchain_item_id: id } of (Array.isArray(list) ? list : []) as { name?: unknown; blockchain_item_id?: unknown }[]) {
      if (typeof name === "string" && typeof id === "string") facts.items.set(name, id);
    }
    return;
  }
  const { contract_address: contract, status } = (data ?? {}) as { contract_address?: unknown; status?: unknown };
  if (part === "curation") {
    if (typeof status === "string") facts.review = status;
  } else if (typeof contract === "string") facts.contract = contract.toLowerCase();
}
