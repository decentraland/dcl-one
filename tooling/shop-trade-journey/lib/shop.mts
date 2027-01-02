// What a person does in the Shop, step by step through its real controls: buy an item, a resale or a whole cart, put a
// token up for sale, change its price or take it down, and make, accept or cancel an offer. The dialogs ask for an
// authorization first when the wallet has not given it yet.
import type { Locator, Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { press } from "./timing.mts";
import { readsAfter, watchRpc } from "./rpc.mts";

const PAGE_MS = 60_000;
/** Between two looks at a dialog that is working. */
const LOOK_MS = 250;
/** A signature or a transaction: the relay's try, the wallet's own, inclusion and the Shop's own reads. */
const SETTLED_MS = 4 * 60_000;

export type Token = { contract: string; tokenId: string };
export type Item = { contract: string; itemId: string };
export const itemUrl = (sites: string, i: Item) => `${sites}/shop/item/${i.contract}/${i.itemId}`;
export const tokenUrl = (sites: string, t: Token) => `${sites}/shop/token/${t.contract}/${t.tokenId}`;

/** The page's own Buy, whichever way it opens the purchase: an item's and a resale's have different test ids. */
export const buyButton = (page: Page) => page.locator('[data-testid="cta-buy-now"], [data-testid="cta-buy"]').first();

export const text = async (page: Page, testId: string) => (await page.getByTestId(testId).first().innerText({ timeout: 10_000 })).replace(/\s+/g, " ").trim();

const said = async (failed: Locator) => new Error(`the Shop said: ${(await failed.first().innerText()).replace(/\s+/g, " ").trim()}`);

/** Waits for something to appear, picturing what a dialog shows meanwhile. */
export async function appears(page: Page, tools: StepTools, awaited: Locator, timeoutMs = PAGE_MS): Promise<void> {
  for (const until = Date.now() + timeoutMs; Date.now() < until && !(await awaited.isVisible()); await page.waitForTimeout(LOOK_MS)) await tools.screen(awaited);
  await awaited.waitFor({ timeout: 1000 });
}

/** When each window last said that what it was doing was done: on Ethereum, that its transaction was confirmed. */
export const confirmedAt = new WeakMap<Page, number>();

/**
 * From a pressed Buy to its success (`doneId`: the dialog's, or the cart's own page): MANA's authorization when it is asked
 * for, and a purchase still confirming.
 */
export async function followPurchase(page: Page, tools: StepTools, doneId = "buy-modal-complete"): Promise<void> {
  // Busy, it is `disabled` or only says so, by the version of the dialog.
  const approve = page.locator('[data-testid="authorize-step-action"]:not([disabled]):not([aria-disabled="true"])');
  const failed = page.getByTestId("buy-error").or(page.getByTestId("authorize-step").getByRole("alert")).or(page.getByTestId("authorize-step-error")).or(page.getByTestId("success-failed")).or(page.getByTestId("success-timed-out"));
  const done = page.getByTestId(doneId);
  const checkAgain = page.getByTestId("buy-modal-pending").getByRole("button", { name: "Check again" });
  const until = Date.now() + SETTLED_MS;
  let approvals = 0;
  let pending = false;
  while (Date.now() < until) {
    if (await done.isVisible()) {
      confirmedAt.set(page, Date.now());
      return;
    }
    if (await failed.first().isVisible()) throw await said(failed);
    if (await approve.isVisible()) {
      if (++approvals > 3) throw new Error("the Shop asked for more than 3 authorizations");
      tools.permission();
      await tools.shot("before authorizing MANA");
      await approve.click();
      // The button is disabled while its authorization runs, then the dialog goes on.
      await approve.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});
    } else if (await checkAgain.isVisible()) {
      await tools.screen(done);
      if (!pending) tools.note("The Shop said the purchase was still being confirmed");
      pending = true;
      await page.waitForTimeout(5000);
      if (await checkAgain.isEnabled().catch(() => false)) await checkAgain.click().catch(() => {});
    } else {
      await tools.screen(done);
      await page.waitForTimeout(LOOK_MS);
    }
  }
  throw new Error("the purchase did not finish in time");
}

export type Method = "credits" | "mana";

/**
 * Ticks one way to pay, alone: the two can be ticked together, and then each pays a part. False when it can't pay the
 * whole price.
 */
async function payOnlyWith(page: Page, method: Method): Promise<boolean> {
  const [chosen, other] = [page.getByTestId(`pay-with-${method}`), page.getByTestId(`pay-with-${method === "mana" ? "credits" : "mana"}`)];
  // A way that can't pay stays on screen with its reason, marked as disabled.
  if ((await chosen.getAttribute("aria-disabled")) === "true") return false;
  if (!(await chosen.isChecked())) await chosen.click();
  if (await other.isChecked()) await other.click();
  // Alone, one that covers only a part is told so under the options, and Buy stays disabled.
  const buy = page.locator('[data-testid="confirm-payment"]:not([disabled])');
  const partOnly = page.getByTestId("payment-method-alone");
  await buy.or(partOnly).first().waitFor({ timeout: PAGE_MS });
  return (await chosen.isChecked()) && !(await other.isChecked()) && !(await partOnly.isVisible());
}

/** Told the price that the screen shows, before the press that pays it. */
export type Priced = (amount: string) => void;
/** Buys one unit of an item from its creator, the whole price paid one way, and returns that price as the dialog shows it. */
export async function buyItem(page: Page, sites: string, item: Item, method: Method, tools: StepTools, priced: Priced = () => {}): Promise<string> {
  const amount = await reviewItem(page, sites, item, method, tools);
  priced(amount);
  await payButton(page).click({ timeout: PAGE_MS });
  await followPurchase(page, tools);
  return amount;
}

/**
 * Goes through `buy` when the relay won't send it: the Shop shows the network fee, and the wallet sends only after the buyer
 * chooses to pay it. `sent`: how many transactions the wallet has sent.
 */
export async function choosesToPayFee(page: Page, tools: StepTools, sent: () => number, buy: () => Promise<unknown>): Promise<void> {
  const before = sent(), choice = page.getByTestId("purchase-pays");
  let over = false;
  const bought = buy().finally(() => (over = true));
  bought.catch(() => {});
  while (!over && !(await choice.isVisible())) await page.waitForTimeout(LOOK_MS);
  if (over) {
    await bought;
    throw new Error("the purchase went on without asking who pays the network fee");
  }
  if (sent() !== before) throw new Error("the wallet sent it before the buyer chose to pay the network fee");
  await ready(choice, "Try again later").waitFor({ timeout: PAGE_MS });
  await ready(choice, "Pay the fee yourself").waitFor({ timeout: PAGE_MS });
  await tools.shot("the relay can't send it, and the Shop asks who pays the network fee");
  if (sent() !== before) throw new Error("the wallet sent it before the buyer chose to pay the network fee");
  await ready(choice, "Pay the fee yourself").click();
  await bought;
}

/** The dialog's own Buy, with a way to pay chosen or with only one there. */
export const payButton = (page: Page) => page.locator('[data-testid="confirm-payment"]:not([disabled]), [data-testid="buy-modal-buy"]:not([disabled])');
/** The first number of what the Shop shows. */
export const figure = (shown: string): number => Number(shown.match(/\d[\d.,]*/)?.[0]?.replace(/,/g, ""));
/** That number of a price. It throws where there is none, or it is zero: a check against it would check nothing. */
export function priceIn(shown: string): number {
  const price = figure(shown);
  if (!(price > 0 && Number.isFinite(price))) throw new Error(`the Shop shows no price where it says “${shown}”`);
  return price;
}

/** Opens an item's purchase from its page, up to the press on Buy, and returns the price as the dialog shows it. */
export async function reviewItem(page: Page, sites: string, item: Item, method: Method, tools: StepTools): Promise<string> {
  await page.goto(itemUrl(sites, item));
  await buyButton(page).waitFor({ timeout: PAGE_MS });
  await tools.shot("the item's page");
  await buyButton(page).click();
  // An account with no MANA is offered Credits alone, with no method to choose.
  const [methods, only] = [page.getByTestId("pay-with-mana"), page.getByTestId("buy-modal-buy")];
  await appears(page, tools, method === "credits" ? methods.or(only) : methods).catch(() => {
    throw new Error(`the Buy dialog offers no ${method === "credits" ? "Credits" : "MANA"}: does the wallet hold any?`);
  });
  // It shows for a moment too before the MANA is read.
  const alone = (await only.isVisible()) && !(await methods.waitFor({ timeout: 3_000 }).then(() => true, () => false));
  if (!alone && !(await payOnlyWith(page, method))) throw new Error(`the wallet's ${method === "credits" ? "Credits don't" : "MANA doesn't"} cover the price`);
  const amount = await text(page, alone ? "item-price" : `pay-with-${method}-amount`);
  await payButton(page).waitFor({ timeout: PAGE_MS });
  await tools.shot("the purchase, before Buy");
  return amount;
}

/** Buys a token from its page at its price in MANA. */
export async function buyTokenWithMana(page: Page, sites: string, token: Token, price: string, tools: StepTools): Promise<void> {
  await startTokenPurchase(page, sites, token, price, tools);
  await followPurchase(page, tools);
}

export async function startTokenPurchase(page: Page, sites: string, token: Token, price: string, tools: StepTools): Promise<void> {
  await page.goto(tokenUrl(sites, token));
  await buyButton(page).waitFor({ timeout: PAGE_MS });
  const shown = await text(page, "item-price");
  if (shown.match(/\d[\d.,]*/)?.[0] !== price) throw new Error(`the token's page shows a price of “${shown}”, not ${price} MANA`);
  await tools.shot("the token on sale, on its page");
  await buyButton(page).click();
  const buy = page.locator('[data-testid="buy-modal-buy"]:not([disabled])');
  await appears(page, tools, buy);
  await tools.shot("the purchase, before Buy");
  await press(buy);
}

/**
 * Follows a dialog of the Shop to `done`, pressing each of its `next` buttons once as it becomes ready. A dialog that ends
 * any other way (blocked, gone, still unconfirmed, no answer, or a relay that did not take it and a fee to pay instead)
 * fails with its words.
 */
export async function finishWith(page: Page, tools: StepTools, flow: { what: string; done: Locator; failed: Locator; next?: Locator }): Promise<void> {
  const { done, failed, what } = flow;
  const next = flow.next ?? NEVER(page);
  const until = Date.now() + SETTLED_MS;
  const pressed = new Set<string>();
  while (Date.now() < until) {
    if (await done.first().isVisible()) {
      confirmedAt.set(page, Date.now());
      return;
    }
    if (await failed.first().isVisible()) throw await said(failed);
    const label = (await next.first().isVisible()) ? (await next.first().innerText({ timeout: 2000 }).catch(() => "")).trim().toLowerCase() : "";
    // The button works through its step: pressed once each, never again while it settles.
    if (label && !pressed.has(label)) {
      pressed.add(label);
      if (label === "authorize") tools.permission();
      await tools.shot(`before “${label}”`);
      await next.first().click();
    } else await tools.screen(done);
    await page.waitForTimeout(LOOK_MS);
  }
  throw new Error(`${what} did not finish in time${pressed.size ? ` after: ${[...pressed].join(", ")}` : ""}`);
}

const NEVER = (page: Page) => page.locator("e2e-nothing");
/** The ways a token dialog ends without doing its work, by its test ids' prefix. */
const endsBadly = (page: Page, prefix: string, ...states: string[]) => states.map((s) => page.getByTestId(`${prefix}-${s}`)).reduce((all, one) => all.or(one), page.getByTestId(prefix).getByTestId("buy-error"));
export const ready = (within: Locator, name: string | RegExp) => within.getByRole("button", { name, disabled: false, ...(typeof name === "string" ? { exact: true } : {}) });

/**
 * From the open sale dialog of a token, puts it up at `price` MANA or changes the price it is on sale for: the price, its
 * review, the authorization when asked, and the signature.
 */
export async function reviewListing(page: Page, price: string, tools: StepTools): Promise<void> {
  const dialog = page.getByTestId("shop-sell");
  await appears(page, tools, dialog.getByLabel("Price"));
  await tools.shot("the form, as it opens");
  await dialog.getByLabel("Price").fill(price);
  await ready(dialog, /^Continue$/).waitFor({ timeout: PAGE_MS });
  await tools.shot("the sale's price, before Continue");
  await ready(dialog, /^Continue$/).click();
  const review = page.getByTestId("shop-sell-confirm");
  await appears(page, tools, review);
  await tools.shot("the sale, before confirming it");
}

/** The seller can learn that the token moved when the Shop checks ownership at confirmation. */
export async function listingWarning(page: Page, tools: StepTools, sold: boolean): Promise<string> {
  const warning = endsBadly(page, "shop-sell", "changed", "blocked");
  await appears(page, tools, warning);
  const words = (await warning.innerText()).replace(/\s+/g, " ").trim();
  const dialog = page.getByTestId("shop-sell");
  if (await dialog.getByTestId("buy-error").isVisible()) {
    const moved = /^Nothing was listed\. .+ isn't in this account anymore\.$/.test(words);
    if (!sold || !moved || !await ready(dialog, "Close").filter({ hasText: /^\s*Close\s*$/ }).isVisible() || await ready(dialog, "Try again").isVisible())
      throw new Error("The Shop stopped the listing with an unexpected error. " + words);
  }
  return words;
}

export async function listToken(page: Page, price: string, tools: StepTools): Promise<void> {
  await reviewListing(page, price, tools);
  await press(ready(page.getByTestId("shop-sell-confirm"), /^(Sell for|Put up for sale)/));
  await finishListing(page, tools);
}
/** Goes on with a listing that is under way, to its end. */
export const finishListing = (page: Page, tools: StepTools) =>
  finishWith(page, tools, {
    what: "the listing",
    done: page.getByTestId("shop-sell-done"),
    failed: endsBadly(page, "shop-sell", "pending", "blocked", "changed", "unknown", "pays", "approval-needed"),
    next: ready(page.getByTestId("shop-sell"), /^(Authorize|Sign listing)$/),
  });

/** Opens one of the owner's actions from the token's own page. */
export async function ownerAction(page: Page, sites: string, token: Token, action: "owner-resell" | "owner-edit-price" | "owner-remove" | "owner-transfer", tools: StepTools): Promise<void> {
  await page.goto(tokenUrl(sites, token));
  await page.getByTestId(action).waitFor({ timeout: PAGE_MS });
  await tools.shot("the token's page, as its owner sees it");
  await page.getByTestId(action).click();
}

/** Takes a token's listing down, from its open dialog. */
export async function removeListing(page: Page, tools: StepTools, follow = true): Promise<void> {
  const review = page.getByTestId("shop-remove-confirm");
  await appears(page, tools, ready(review, /^Remove listing$/));
  await tools.shot("the listing, before removing it");
  await press(ready(review, /^Remove listing$/));
  if (follow) await finishRemoving(page, tools);
}
export const finishRemoving = (page: Page, tools: StepTools) =>
  finishWith(page, tools, {
    what: "removing the listing",
    done: page.getByTestId("shop-remove-done"),
    failed: endsBadly(page, "shop-remove", "pending", "blocked", "unknown").or(page.getByTestId("shop-gasless-failed")),
  });

/** Offers `price` MANA for a token from its page, with the expiration date the Shop proposes. */
export async function makeOffer(page: Page, sites: string, token: Token, price: string, tools: StepTools, checkDate?: "tomorrow" | ((date: string) => void)): Promise<void> {
  await page.goto(tokenUrl(sites, token));
  await page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
  await tools.shot("the token's page");
  await page.getByTestId("cta-make-offer").click();
  await sendOffer(page, price, tools, checkDate);
}
/** The form that makes an offer, from its opening to its end. */
export async function sendOffer(page: Page, price: string, tools: StepTools, checkDate?: "tomorrow" | ((date: string) => void)): Promise<void> {
  const dialog = page.getByRole("dialog");
  await appears(page, tools, dialog.getByLabel("Offer amount"));
  await tools.shot("the form, as it opens");
  await dialog.getByLabel("Offer amount").fill(price);
  await ready(dialog, /^Send offer$/).waitFor({ timeout: PAGE_MS });
  if (checkDate) {
    const field = dialog.locator('input[type="date"]:visible');
    if (checkDate === "tomorrow") {
      const date = new Date();
      date.setDate(date.getDate() + 1);
      const day = date.toLocaleDateString("sv-SE");
      if (await field.getAttribute("min", { timeout: PAGE_MS }) !== day) throw new Error("Unexpected earliest offer date");
      await field.fill(day, { timeout: PAGE_MS });
      if (await field.inputValue() !== day) throw new Error("The offer date did not change");
    } else checkDate(await field.inputValue({ timeout: PAGE_MS }));
  }
  await tools.shot("the offer, before sending it");
  await press(ready(dialog, /^Send offer$/));
  await finishWith(page, tools, {
    what: "the offer",
    done: page.getByRole("dialog", { name: "Offer sent!" }),
    failed: dialog.getByRole("alert"),
    next: ready(dialog, /^(Authorize|Sign offer)$/),
  });
}

/** The account's offers, in My items. */
export async function openOffers(page: Page, sites: string, tab: "Received" | "Made"): Promise<void> {
  await page.goto(`${sites}/shop/my-items?section=bids`);
  await page.getByRole("tab", { name: tab }).click({ timeout: PAGE_MS });
}

/** Accepts the offer of `price` MANA on a token: found in My items, reviewed on the token's offers, its amount typed again. */
export async function acceptOffer(page: Page, sites: string, token: Token, price: string, tools: StepTools, follow = true, relayOnly = false): Promise<void> {
  await openOffers(page, sites, "Received");
  const review = page.getByTestId("shop-bid-row").locator(`a[href*="/token/${token.contract}/${token.tokenId}/bids"]`);
  await review.first().waitFor({ timeout: PAGE_MS });
  await tools.shot("the offer among the ones received");
  await review.first().click();
  const accept = ready(page.locator("body"), /^Accept$/).first();
  await accept.waitFor({ timeout: PAGE_MS });
  await tools.shot("the token's offers");
  await accept.click();
  const confirm = page.getByTestId("shop-accept-confirm");
  const amount = confirm.getByLabel("Enter the offer amount to confirm");
  await appears(page, tools, amount);
  await tools.shot("the offer, as its review opens");
  await amount.fill(price);
  await ready(confirm, /^Accept offer$/).waitFor({ timeout: PAGE_MS });
  await tools.shot("the offer, before accepting it");
  await press(ready(confirm, /^Accept offer$/));
  if (!follow) return;
  await confirm.waitFor({ state: "hidden", timeout: 30_000 });
  await finishWith(page, tools, {
    what: "accepting the offer",
    done: page.getByTestId("shop-accept-done"),
    // The dialog that offers to pay the fee stays until someone answers it.
    failed: endsBadly(page, "shop-accept", "pending", "blocked", "gone", "unknown", "approval-needed", ...(relayOnly ? ["pays"] : [])),
    next: ready(page.getByTestId("shop-accept"), /^(Authorize|Accept offer)$/),
  });
}

/** Cancels the account's own offer on an item or token, from the ones it made in My items. */
export async function cancelOffer(page: Page, sites: string, token: Token | Item, tools: StepTools, follow = true): Promise<void> {
  await openOffers(page, sites, "Made");
  const path = "itemId" in token ? itemUrl("", token) : `/token/${token.contract}/${token.tokenId}`;
  const row = page.getByTestId("shop-bid-row").filter({ has: page.locator(`a[href$="${path}"]`) });
  await row.first().waitFor({ timeout: PAGE_MS });
  if ((await row.count()) !== 1) throw new Error(`it has ${await row.count()} open offers on the token, not one`);
  await tools.shot("the offer among the ones made");
  await ready(row, /^Cancel bid$/).click();
  await confirmCancelling(page, tools, follow);
}
/** The dialog that cancels an offer, from its question to its end. */
export async function confirmCancelling(page: Page, tools: StepTools, follow = true): Promise<void> {
  const confirm = page.getByTestId("shop-cancel-offer-confirm");
  await appears(page, tools, ready(confirm, /^Cancel offer$/));
  await tools.shot("the offer, before cancelling it");
  await press(ready(confirm, /^Cancel offer$/));
  if (follow) await finishCancelling(page, tools);
}
export const finishCancelling = (page: Page, tools: StepTools) =>
  finishWith(page, tools, {
    what: "cancelling the offer",
    done: page.getByTestId("shop-cancel-offer-done"),
    failed: endsBadly(page, "shop-cancel-offer", "pending", "blocked", "unknown", "pays"),
  });

/** Sends a token to `address` from the open form, up to the press that confirms it. */
export async function sendTo(page: Page, address: string, tools: StepTools): Promise<void> {
  const form = page.getByTestId("shop-transfer");
  await form.getByLabel("Recipient address").fill(address);
  await tools.shot("the address, before Continue");
  await ready(form, /^Continue$/).click();
  const go = ready(page.getByTestId("shop-transfer-confirm"), /^Transfer$/);
  await appears(page, tools, go);
  await tools.shot("the transfer, before confirming it");
  await press(go);
}
export async function finishSending(page: Page, tools: StepTools): Promise<void> {
  await tools.wait("the transfer to finish", async () => ((await page.getByTestId("shop-transfer-done").isVisible()) ? true : undefined), 4 * PAGE_MS);
  confirmedAt.set(page, Date.now());
}

/** Puts each item in the cart from its own page, and opens the cart. */
export async function fillCart(page: Page, sites: string, items: Item[], tools: StepTools): Promise<void> {
  for (const [n, item] of items.entries()) {
    await page.goto(itemUrl(sites, item));
    await page.getByTestId("cta-add-to-cart").waitFor({ timeout: PAGE_MS });
    await tools.shot(`item ${n + 1}'s page`);
    await page.getByTestId("cta-add-to-cart").click();
    await page.getByTestId("cart-drawer-line").nth(n).waitFor({ timeout: PAGE_MS });
  }
  await tools.shot("the cart's drawer, with every item");
  await page.goto(`${sites}/shop/cart`);
  const lines = page.locator("article.shop-cartline");
  await lines.nth(items.length - 1).waitFor({ timeout: PAGE_MS });
  if ((await lines.count()) !== items.length) throw new Error(`the cart holds ${await lines.count()} lines, not ${items.length}`);
}

/** Pays the open cart one way, whole, ends on the purchase's own page, and returns the price on the button. */
export async function payCart(page: Page, method: Method, tools: StepTools, priced: Priced = () => {}): Promise<string> {
  const pay = page.locator(`[data-testid="pay-with-${method}"]:not([disabled])`);
  await appears(page, tools, pay);
  await tools.shot("the cart, before paying");
  const amount = await text(page, `pay-with-${method}`);
  priced(amount);
  await pay.click();
  await followPurchase(page, tools, "success-done");
  return amount;
}

/** What the Shop's API answers on `path`, or undefined while it does not answer. */
async function answer<T>(url: string): Promise<T | undefined> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (res?.ok) return (await res.json()) as T;
  await res?.body?.cancel();
  return undefined;
}
export const shopApi = <T,>(sites: string, path: string) => answer<T>(`${sites}/shop-api/v1/${path}`);
/** A field that the site always gives, null included: an answer without it says nothing, not even that there is none. */
function fieldOf(x: unknown, name: string): unknown {
  if (typeof x !== "object" || x === null || !(name in x)) throw new Error(`the site's answer has no “${name}”`);
  return (x as Record<string, unknown>)[name];
}
/** The last block whose LAND and Estate owners the site shows: null when it says that it shows none yet, and undefined while it
 * doesn't answer. */
export const landReadTo = async (sites: string): Promise<number | null | undefined> => {
  const status = await answer<unknown>(`${sites}/lambdas/land-authz/status`);
  if (status === undefined) return undefined;
  const cursor = fieldOf(status, "cursor");
  const read = cursor === null ? null : fieldOf(cursor, "foldedBlock");
  if (read !== null && !(Number.isSafeInteger(read) && (read as number) >= 0)) throw new Error(`the site says that it has read who owns each LAND up to “${String(read)}”, which is no block`);
  return read as number | null;
};

export type TokenRecord = { name: string; owner: string; order: { price: string; status: string } | null };
type NftRow = { nft?: { name?: string; owner?: string; tokenId?: string }; order?: TokenRecord["order"]; rental?: { status?: string } | null };
const recordOf = (row: NftRow | undefined): TokenRecord | undefined => (row?.nft?.owner ? { name: row.nft.name ?? "", owner: row.nft.owner.toLowerCase(), order: row.order ?? null } : undefined);

/** One token: its name, its owner and its open order, or undefined while the Shop does not know it. */
export const tokenRecord = async (sites: string, t: Token) => recordOf((await shopApi<{ data?: NftRow[] }>(sites, `nfts?contractAddress=${t.contract}&tokenId=${t.tokenId}`))?.data?.[0]);

const heldRows = async (sites: string, contract: string, owner: string): Promise<(NftRow & { nft: { tokenId: string } })[]> => {
  const rows = (await shopApi<{ data?: NftRow[] }>(sites, `nfts?contractAddress=${contract}&owner=${owner.toLowerCase()}&first=50`))?.data;
  if (!rows) throw new Error("the Shop doesn't say which tokens a wallet holds");
  return rows.filter((r): r is NftRow & { nft: { tokenId: string } } => !!r.nft?.tokenId && r.nft.owner?.toLowerCase() === owner.toLowerCase());
};
/** Which item of its collection a token is a copy of: the collections write it in the token's number, above its last 216 bits. */
export const itemOf = (t: Token): string => String(BigInt(t.tokenId) >> 216n);
/** The tokens of `contract` that `owner` holds, whatever is asked for them: the first 50. */
export const tokensOf = async (sites: string, contract: string, owner: string): Promise<Token[]> => (await heldRows(sites, contract, owner)).map((r) => ({ contract, tokenId: r.nft.tokenId }));

/** The tokens of `contract` that `owner` holds and has not put up for sale or for rent. It fails when the Shop doesn't say: none is
 * something else. */
export async function idleTokens(sites: string, contract: string, owner: string): Promise<Token[]> {
  return (await heldRows(sites, contract, owner)).flatMap((r) => (!r.order && r.rental?.status !== "open" ? [{ contract, tokenId: r.nft.tokenId }] : []));
}
export const idleToken = async (sites: string, contract: string, owner: string): Promise<Token | undefined> => (await idleTokens(sites, contract, owner))[0];

export type Offer = { id: string; bidder: string; price: string };
/** The open offers on a token, or undefined while the Shop does not answer. */
export const offersOn = async (sites: string, t: Token) => (await shopApi<{ data?: { results?: Offer[] } }>(sites, `bids?contractAddress=${t.contract}&tokenId=${t.tokenId}&status=open&limit=100`))?.data?.results;
/** An idle token of `owner` that nobody has an offer on either, which would be taken for one of the run's. */
export async function freeToken(sites: string, contract: string, owner: string): Promise<Token | undefined> {
  for (const t of await idleTokens(sites, contract, owner)) {
    const offers = await offersOn(sites, t);
    if (!offers) throw new Error("the Shop doesn't say what is offered for a token");
    if (!offers.length) return t;
  }
  return undefined;
}

export type ItemRow = { isOnSale?: boolean; contractAddress: string; itemId: string; name: string; category: string; price: string; available: number; priceCurrency: string | null; tradeId?: string | null };
/** The catalogue's items that `query` asks for. */
export const catalogue = async (sites: string, query: string): Promise<ItemRow[]> => (await shopApi<{ data?: ItemRow[] }>(sites, `items?${query}`))?.data ?? [];
export type ResaleRow = { nft: { name: string; contractAddress: string; tokenId: string; itemId: string; owner: string }; order: { price: string } | null };
/** The tokens on sale by their owners. */
export const resales = async (sites: string): Promise<ResaleRow[]> => (await shopApi<{ data?: ResaleRow[] }>(sites, "nfts?isOnSale=true&first=50&network=MATIC"))?.data ?? [];
/** The collection's items on sale from their creator for MANA. */
const itemsOnSale = async (sites: string, contract: string): Promise<ItemRow[]> =>
  ((await shopApi<{ data?: ItemRow[] }>(sites, `items?contractAddress=${contract}&isOnSale=true&first=100&sortBy=cheapest`))?.data ?? []).filter((r) => r.priceCurrency === "MANA" && r.available > 0);

/** What the item's creator asks for it in MANA, or undefined when it is not on sale for MANA. */
export async function priceOf(sites: string, item: Item): Promise<bigint | undefined> {
  const row = (await itemsOnSale(sites, item.contract)).find((r) => r.itemId === item.itemId);
  return row && BigInt(row.price);
}

/** `count` items of `contract` on sale from their creator for `price` MANA each. */
export async function itemsAt(sites: string, contract: string, price: bigint, count: number): Promise<Item[]> {
  const rows = await itemsOnSale(sites, contract);
  const found = rows.filter((r) => r.price === String(price)).slice(0, count);
  if (found.length < count) throw new Error(`the collection has ${found.length} items on sale at that price, and the cart needs ${count}`);
  return found.map((r) => ({ contract, itemId: r.itemId }));
}

/** `allowance` and `isApprovedForAll`. */
const PERMISSION_READS = ["0xdd62ed3e", "0xe985e9c5"];

/** How a case starts its note of the permissions that were off and still showed as on. A local report looks for it. */
export const untilReload = "Until a reload, the page went on showing as on: ";

/**
 * Turns off every permission the Shop's Settings list, one at a time, and returns their names there. `count`: how many the
 * chain has on, since the page lists each as it learns of it. `stuck`: the ones the page still offered to turn off once it
 * was done with them, which a reload takes away.
 */
export async function turnOffPermissions(page: Page, sites: string, count: number, tools: StepTools): Promise<{ off: string[]; stuck: string[] }> {
  await page.goto(`${sites}/shop/settings`);
  const rows = page.getByTestId("authorization");
  await (count ? rows.nth(count - 1) : page.getByText("Nothing is on for your MANA or the items you have.")).waitFor({ timeout: PAGE_MS });
  await tools.shot("the permissions that are on");
  const labels = await rows.getByRole("button", { name: /^Turn off / }).evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")!));
  const named = (label: string) => label.replace("Turn off ", "");
  const stuck: string[] = [];
  for (const label of labels) {
    const button = page.getByRole("button", { name: label, exact: true });
    const row = rows.filter({ has: button });
    await button.waitFor({ timeout: PAGE_MS });
    // Its contract's link says which reads are this one's.
    const linked = await row.getByRole("link").evaluateAll((links) => links.flatMap((a) => a.getAttribute("href")?.toLowerCase().match(/0x([0-9a-f]{40})/)?.[1] ?? []));
    const rpc = watchRpc(page);
    await button.click();
    const until = Date.now() + SETTLED_MS;
    // Its row goes once it is off, and the button works until then: one that is ready again was left on the page.
    for (let ready = 0; await row.count(); ) {
      await page.waitForTimeout(500);
      if (await row.getByRole("alert").count()) throw await said(row.getByRole("alert"));
      if (Date.now() > until) throw new Error(`the Shop did not finish in time: ${label}`);
      ready = (await button.isEnabled({ timeout: 1000 }).catch(() => false)) ? ready + 1 : 0;
      if (ready < 6) continue;
      stuck.push(named(label));
      await tools.shot("turned off, and still on the page as on");
      await page.reload();
      break;
    }
    rpc.stop();
    const [first] = readsAfter(rpc.asked, Date.now(), (r) => PERMISSION_READS.includes(r.data.slice(0, 10)) && linked.some((a) => r.data.includes(a)), (answer) => (answer ? "it was still on" : "it was off"));
    if (first) tools.note(`${named(label)}. ${first}`);
  }
  return { off: labels.map(named), stuck };
}
