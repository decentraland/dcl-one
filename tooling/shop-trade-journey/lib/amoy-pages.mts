import { spawnSync } from "node:child_process";
import type { Locator, Page } from "playwright-core";
import type { Pins } from "./amoy-chain.mts";
import type { AmoyGuard } from "./amoy-guard.mts";
import { limits, requireAmoy as need, cardCase, tagFor, type Action } from "./amoy-limits.mts";
import { atCardPage, paysByCard } from "./card.mts";
import { cents } from "./credits.mts";
import { STORE } from "./stops.mts";
import type { StepTools } from "./evidence.mts";
import {
  acceptOffer, buyButton, buyItem, buyTokenWithMana, cancelOffer, fillCart, finishSending,
  followPurchase, itemUrl, listToken, makeOffer, ownerAction, payCart, priceIn, removeListing,
  sendTo, text, tokenUrl,
} from "./shop.mts";

export const checksHeld = (id: string) => ["UC-02b", "UC-04e", "UC-07j", "UC-07k"].includes(id);
const heldFix = "6a00c645b8de3077003bfa000d3ef732bf34b602";
export function hasHeldFix(commit: string) {
  if (!/^[a-f0-9]{10,40}$/.test(commit)) return false;
  return spawnSync("git", ["merge-base", "--is-ancestor", heldFix, commit], {
    cwd: import.meta.dirname, stdio: "ignore", timeout: 5000, env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1" },
  }).status === 0;
}

export async function heldNote(page: Page, supported: boolean, pending: boolean) {
  if (pending) return { skipped: true, failed: false, note: "Credits notice not checked because another purchase was pending at the start" };
  if (!supported) return { skipped: true, failed: false, note: "Credits notice not checked. Git could not confirm the update on this site version." };
  const read = async () => {
    await page.getByTestId("navbar-credits").first().waitFor({ state: "attached", timeout: 30_000 });
    return await page.getByTestId("held-credits").count() > 0;
  };
  const before = await read();
  await page.reload({ waitUntil: "domcontentloaded" });
  const after = await read();
  return { skipped: false, failed: before || after, note: "Credits on hold " + (before ? "shown" : "absent") + " after purchase and " +
    (after ? "shown" : "absent") + " after reloading" };
}

const tokenOf = (t: Pins) => ({ contract: t.collection, tokenId: t.token });
const itemsOf = (t: Pins) => t.items.map(itemId => ({ contract: t.collection, itemId }));

function tools(gate: AmoyGuard, photo: () => Promise<void>): StepTools {
  const never = (): never => { throw new Error("email-unexpected-send"); };
  const check = () => need(gate.active());
  return {
    dispatched: never, sent: never, note: check, permission: check, permissions: () => 0,
    shot: async () => { check(); await photo(); }, screen: async () => check(),
    async wait<T>(_what: string, probe: () => Promise<T | undefined>, timeout: number) {
      for (const end = Date.now() + timeout; Date.now() < end;) {
        check();
        const value = await probe();
        if (value !== undefined) return value;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      throw new Error("email-page-timeout");
    },
  };
}

export type PageStage = "opening the Shop" | "checking the balance" | "opening the purchase" | "reading the pack" |
  "waiting for the test checkout" | "completing the test checkout" | "checking the purchase" | "checking the result" |
  "changing the listing" | "making the offer" | "canceling the offer" | "accepting the offer" | "transferring the item" |
  "turning off the permission";
type Stage = (name: PageStage) => void;

async function orderPack(page: Page, t: Pins, s: StepTools, gate: AmoyGuard, stage: Stage) {
  const cart = t.items.length === 2;
  if (cart) await page.getByTestId("pay-with-credits-topup").click();
  else {
    await page.goto(itemUrl(t.origin, itemsOf(t)[0]));
    await buyButton(page).click();
  }
  stage("reading the pack");
  const dialog = cart ? "cart-checkout" : "buy-modal";
  const order = page.getByTestId(dialog + "-topup");
  await order.waitFor();
  const missing = (await text(page, dialog + "-insufficient")).match(/need to buy ([\d,]+) Credits/i);
  need(missing && priceIn(await text(page, "topup-total-credits")) === 50 && gate.ready());
  gate.price(cents(priceIn(missing[1])));
  stage("waiting for the test checkout");
  await order.click();
  await gate.waitForCheckout();
  await atCardPage({ page }, s);
  stage("completing the test checkout");
  await paysByCard({ page }, s, "pays", tagFor(t.id));
  stage("checking the purchase");
  await followPurchase(page, s, cart ? "success-done" : "buy-modal-complete");
}

export async function act(page: Page, t: Pins, gate: AmoyGuard, observed: (action: Action, credits?: () => Promise<unknown>) => Promise<void>,
  photo: () => Promise<void>, ready: () => Promise<void>, stage: Stage = () => {}) {
  const { id, origin } = t;
  const cap = limits[id];
  const s = tools(gate, photo);
  const items = itemsOf(t);
  const token = tokenOf(t);
  await page.goto(origin + "/shop/overview");
  await page.getByRole("button", { name: /^Account: / }).first().waitFor();
  if (cap.credits) {
    stage("checking the balance");
    await s.wait("balance", async () => gate.ready() || undefined, 30_000).catch(() => need(false, "Credits balance"));
  }
  await ready();
  gate.arm();
  const final = cap.actions.at(-1)!;
  switch (final) {
    case "credits": case "buy": {
      stage("opening the purchase");
      const method = cap.credits ? "credits" : "mana";
      const price = (amount: string) => {
        if (cap.credits) gate.price(cents(priceIn(amount)));
        else need(priceIn(amount) === cap.mana);
      };
      if (items.length === 2) await fillCart(page, origin, items, s);
      if (cardCase(id)) await orderPack(page, t, s, gate, stage);
      else if (items.length === 2) await payCart(page, method, s, price);
      else await buyItem(page, origin, items[0], method, s, price);
      break;
    }
    case "resale":
      stage("opening the purchase");
      await buyTokenWithMana(page, origin, token, "1", s);
      break;
    case "list": case "reprice":
      stage("changing the listing");
      await ownerAction(page, origin, token, final === "list" ? "owner-resell" : "owner-edit-price", s);
      await listToken(page, final === "list" ? "1" : "1.5", s);
      break;
    case "remove":
      stage("changing the listing");
      await ownerAction(page, origin, token, "owner-remove", s);
      await removeListing(page, s);
      break;
    case "withdraw":
      stage("making the offer");
      await makeOffer(page, origin, token, "1", s, "tomorrow");
      await observed("offer");
      stage("canceling the offer");
      await cancelOffer(page, origin, token, s);
      break;
    case "accept":
      stage("accepting the offer");
      await acceptOffer(page, origin, token, "1", s);
      break;
    case "transfer":
      stage("transferring the item");
      await ownerAction(page, origin, token, "owner-transfer", s);
      await sendTo(page, t.other, s);
      await finishSending(page, s);
      break;
    case "revoke": {
      stage("turning off the permission");
      await page.goto(origin + "/shop/settings");
      const row = page.getByTestId("authorization").filter({ has: page.locator(`a[href*="${STORE}" i]`) });
      await row.getByRole("button", { name: /^Turn off .*MANA/i }).click();
      await row.waitFor({ state: "detached", timeout: 120_000 });
      break;
    }
    default: throw new Error("email-amoy-action");
  }
  stage("checking the result");
  await observed(final, !cap.credits ? undefined : () => s.wait("settlement", async () => {
    if (gate.settled()) return true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    return gate.settled() || undefined;
  }, 300_000));
}

/** Whether `row` is in a list that shows a few rows at a time: it goes on to the next page until it finds it or they end. */
export async function onSomePage(list: Locator, row: Locator): Promise<boolean> {
  const next = list.getByRole("button", { name: "Next page", exact: true });
  for (let page = 0; page < 100; page++) {
    if (await row.isVisible()) return true;
    if (!await next.count() || !await next.first().isEnabled()) return false;
    // The rows of the page before stay until the new ones come, also when the line that counts them has already changed.
    const rows = list.locator('a[href*="/shop/token/"]'), links = () => rows.evaluateAll((all) => all.map((a) => a.getAttribute("href")).join(" ")), shown = await links();
    await next.first().click();
    const end = Date.now() + 10_000;
    for (let now = shown; now === shown || !now; now = await links()) {
      if (Date.now() > end) return false;
      await list.page().waitForTimeout(100);
    }
    await row.waitFor({ timeout: 1500 }).catch(() => {});
  }
  return false;
}

// A fresh signed-out page must show this copy, even when the recipient already owns another one.
export async function visitor(page: Page, t: Pins, action: Action, mints: string[], gate: AmoyGuard) {
  const token = tokenOf(t);
  async function shows() {
    if (action === "offer" || action === "withdraw") {
      await page.goto(tokenUrl(t.origin, token));
      await page.getByTestId("item-activity").getByRole("tab", { name: "Offers" }).click();
      const offered = page.getByTestId("activity-offer").locator(`a[href$="/accounts/${t.account}" i]`);
      const empty = page.getByText("There are no offers yet", { exact: true });
      await offered.or(empty).first().waitFor();
      return action === "offer" ? await offered.first().isVisible() : await empty.isVisible();
    }
    if (action === "list" || action === "reprice" || action === "remove") {
      await page.goto(tokenUrl(t.origin, token));
      const off = page.getByTestId("detail-not-for-sale");
      // Signed out, the button that buys has a name of its own: it asks to sign in first.
      const buy = page.locator('[data-testid="cta-buy-now"], [data-testid="cta-buy"], [data-testid="cta-sign-in"]').first();
      await buy.or(off).first().waitFor();
      return action === "remove" ? await off.isVisible() && !await buy.isVisible() :
        await buy.isVisible() && priceIn(await text(page, "item-price")) === (action === "list" ? 1 : 1.5);
    }
    const recipient = action === "transfer" || action === "accept" ? t.other : t.account;
    const tokens = action === "buy" || action === "credits" ? mints : [t.token];
    if (tokens.length !== t.items.length) return false;
    for (const tokenId of tokens) {
      await page.goto(itemUrl(t.origin, { contract: t.collection, itemId: String(BigInt(tokenId) >> 216n) }));
      await page.getByTestId("item-activity").getByRole("tab", { name: "Owners" }).click();
      const row = page.getByTestId("activity-owner").filter({ has: page.locator(`a[href$="/accounts/${recipient}" i]`) });
      await page.getByTestId("activity-owner").first().waitFor();
      if (!await onSomePage(page.getByTestId("item-activity"), row.locator(`a[href$="/token/${t.collection}/${tokenId}" i]`).first())) return false;
    }
    return true;
  }
  page.setDefaultTimeout(5000);
  for (const end = Date.now() + 300_000; gate.active() && Date.now() < end;) {
    if (await shows().catch(() => false)) return Date.now();
    await page.waitForTimeout(1500);
  }
  throw new Error("email-visitor-timeout");
}
