import { encodeFunctionData, maxUint256, parseAbi, parseEther, toHex } from "viem";
import type { Locator, Page } from "playwright-core";
import type { Stops, StepTools } from "./evidence.mts";
import { holds, offered, onSale } from "./given.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { simulateFee } from "./polygon-fee.mts";
import { acceptsSeed, oldOrder, oneAcceptance, orders } from "./polygon-local.mts";
import { priceNotice, watchOldOrder } from "./polygon-price.mts";
import { earlierOrder, onlyButtons, transferMessage } from "./polygon-retry.mts";
import { isolateRelay, relayScript, type RelayState } from "./polygon-relay.mts";
import { PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { acceptOffer, buyButton, cancelOffer, ownerAction, removeListing, sendTo, startTokenPurchase, text, tokenUrl, type Token } from "./shop.mts";
import { seesAllowance, seesApproval, seesMana, seesOnChain } from "./stage.mts";
import { onlyOf } from "./staged.mts";
import { accepts, cancels, letsSpendMana, MARKETPLACE, stopsMana, transfers } from "./stops.mts";

const titles = {
  "11r": "Buy a signed listing with MANA when the permission reply is lost",
  "11p": "Buy an old listing: check an earlier purchase without sending again. " + priceNotice,
  "11o": "Buy an old listing: reload while the relay is working. " + priceNotice,
  "15g": "Take it down: the relay fails without saying whether it sent the request",
  "16k": "Make an offer: two minutes do not clear a missing permission reply",
  "16j": "Make an offer: the MANA permission gets no transaction number",
  "17f": "Cancel an offer: the relay can't rule out a send",
  "18l": "Accept an offer: the relay times out with a transaction number",
  "18m": "Accept an offer: the relay times out without a transaction number",
  "18n": "Accept an offer: the reply is lost after the relay sends it",
  "20k": "Transfer an item: the connection drops after sending",
  "20l": "Transfer an item: confirm in a second tab while the first is waiting",
  "20m": "Transfer an item: try again after no reply",
  "20n": "Transfer an item: try again after reloading",
  "20o": "Transfer an item: try again in another tab",
  "20p": "Transfer an item: the earlier signature can no longer run",
  "20q": "Transfer an item: another request is in flight or its result is unknown",
  "21j": "Turn off a permission: a refusal forwarded without proof",
  "20s": "Transfer an item: another tab acted after the review",
  "20t": "Transfer an item: the browser can't store the request",
  "20u": "Transfer an item: the browser has no Web Locks",
  "20x": "Transfer an item: storage is full before signing",
  "20r": "Transfer an item: the relay's reply can't be read",
};
type Id = keyof typeof titles;
const pay = (page: Page) => page.getByRole("button", { name: /Pay the fee yourself/i });
export function reopenTransfer(url: string, token: string) {
  const at = new URL(url), expected = new URL(token);
  if (at.origin !== expected.origin || ![expected.pathname, expected.pathname + "/transfer"].includes(at.pathname))
    throw new Error("The reloaded page is for another transfer");
  return at.pathname === expected.pathname;
}

export function uncertainText(id: Id) {
  if (id.startsWith("20")) return /We couldn't tell whether the transfer of .+ went out\./i;
  if (id.startsWith("16")) return /We couldn't confirm whether the transaction went through\. It may still complete, so check before trying again\./i;
  if (id === "21j") return /We couldn't tell whether this was turned off\. Wait a few minutes, then reload this page to check\./i;
  if (id === "17f") return /We couldn't tell whether your offer for .+ was cancelled\./i;
  if (id === "15g") return /We couldn't tell whether the listing of .+ was taken down\./i;
  if (id.startsWith("11")) return /We couldn't tell whether you bought .+\. Wait a few minutes and check My items before you try again\./i;
  return /We couldn't tell whether the offer for .+ was accepted\./i;
}

async function uncertain(page: Page, id: Id) {
  const panel = id.startsWith("20") ? page.getByTestId("shop-transfer-unknown") :
    id.startsWith("18") ? page.getByTestId(/^shop-accept-(unknown|pending)$/) :
    id.startsWith("11") ? page.getByTestId("order-unknown") :
    id === "15g" ? page.getByTestId("shop-remove-unknown") : id === "17f" ? page.getByTestId("shop-cancel-offer-unknown") :
    id === "21j" ? page.getByTestId("authorization").filter({ hasText: /tell whether this was turned off/i }) : page.getByRole("dialog");
  const pending = /You accepted the offer for .+, and Polygon Amoy hasn't confirmed it yet\./i;
  const expected = uncertainText(id);
  await panel.filter({ hasText: id === "18l" ? new RegExp(expected.source + "|" + pending.source, "i") : expected }).first().waitFor({ timeout: PAGE_MS });
  const text = (await panel.first().innerText()).replace(/\s+/g, " ");
  if (/nothing was sent|nothing went out/i.test(text) || await pay(page).count()) throw new Error("The page offers payment or rules out a send: " + text);
  if (id === "18l" && pending.test(text)) await panel.getByRole("link", { name: "View transaction" }).waitFor({ timeout: PAGE_MS });
  if (!id.startsWith("16") && id !== "21j") await panel.getByRole("button", { name: "Close", exact: true }).waitFor({ timeout: PAGE_MS });
  if (id === "11p") await onlyButtons(panel, ["Close"]);
  if (id.startsWith("20")) await transferMessage(page, false);
  if (id.startsWith("20") || id === "15g") await panel.getByRole("button", { name: "Go to my items", exact: true }).waitFor({ timeout: PAGE_MS });
  return text;
}

const failed = "The transfer didn't go through. ";
const unavailable = "We can't check if an earlier request is still in progress, so nothing was sent. ";
const storageError = unavailable + "Allow this site to store data in your browser and try again.";
export const transferAlert = {
  "20l": "Another request for this is still open, here or in another tab. Nothing new was sent.",
  "20s": failed + "This changed since you opened it, so nothing was sent. Review it and try again.",
  "20t": storageError, "20x": storageError,
  "20u": unavailable + "Reload the page and try again, or use another browser.",
};

export function requestCounts(counts: { wallet: number; signatures: number; relay: number; finished: number }, expected: number, done = expected) {
  const { wallet, signatures, relay, finished } = counts;
  const report = `${wallet} wallet requests, ${signatures} signatures, ${relay} relay requests, ${finished} finished`;
  if (wallet !== expected || signatures !== expected || relay !== expected || finished !== done)
    throw new Error(`Expected ${expected} wallet and relay requests with ${done} finished. Got ${report}`);
  return report;
}

function checkCounts(c: Context, state: RelayState, expected: number, done = expected) {
  const x = c.a;
  const report = requestCounts({ wallet: x.wallet.wanted.length - state.before, signatures: state.signed.length,
    relay: state.posts, finished: state.finished }, expected, done);
  if (state.switches || x.wallet.chainId() !== SEPOLIA.chain.id || x.wallet.submissions || x.wallet.bound.length || x.cut.length)
    throw new Error(`Expected no switch or wallet payment. Got ${report}, ${state.switches} switches. ${x.cut.join(", ")}`);
  return report;
}

async function blockedTransfer(tab: Page, id: keyof typeof transferAlert) {
  const alert = tab.getByTestId("buy-error").getByRole("alert");
  await alert.waitFor({ timeout: PAGE_MS });
  const text = (await alert.textContent())?.replace(/\s+/g, " ").trim();
  if (text !== transferAlert[id]) throw new Error("Unexpected transfer message: " + text);
  const dialog = tab.getByRole("dialog").filter({ has: alert });
  for (const name of ["Cancel", "Try again"]) await dialog.getByRole("button", { name, exact: true }).waitFor({ timeout: PAGE_MS });
  if (await pay(tab).count()) throw new Error("The blocked press offered payment");
  return text;
}

export async function offerMessage(dialog: Locator) {
  await dialog.getByRole("button", { name: "Authorize", exact: true, disabled: false }).waitFor({ timeout: PAGE_MS });
  const reply = dialog.locator('[data-tone="error"], [data-tone="warning"]').filter({ hasText: /\S/ });
  return (await reply.innerText({ timeout: PAGE_MS })).replace(/\s+/g, " ").trim();
}

export async function retryWarning(panel: Locator, text: string, safe: () => void, shot: StepTools["shot"]) {
  if (!text) return;
  safe();
  await shot(text);
  await onlyButtons(panel, ["Close", "Try again"]);
  safe();
  await panel.getByRole("button", { name: "Try again", exact: true }).click({ timeout: PAGE_MS });
}

export function permissionRetry(warning: string, requests: number, nonces: bigint[]) {
  const [first, second] = nonces;
  const seen = (warning ? "Warning first “" + warning + "”" : "No warning first") + ", " + requests + " wallet request(s)";
  if (second === undefined) return seen + ", no signature on the retry";
  if (first !== second) throw new Error(seen + ". The second signature used a different nonce. First " + first + ", second " + second);
  return seen + ", signed again with the same nonce " + second;
}

export const unlimitedPermission = (buyer: string): Stops => asked => {
  if (asked.by?.chain !== AMOY.chain.id || asked.by.from.toLowerCase() !== buyer.toLowerCase() ||
      !asked.what.endsWith("with a signature") || asked.call?.args[1] !== maxUint256)
    throw new Error("Expected A's unlimited MANA permission on Polygon Amoy. The wallet was asked " + asked.what);
  return letsSpendMana(MARKETPLACE, "1")(asked);
};

export function purchaseWarning(message: string) {
  const pending = "Your MANA authorization is still confirming on Polygon Amoy. Press Authorize again in a moment to check it.";
  if (message !== pending && message.match(uncertainText("16k"))?.[0] !== message)
    throw new Error("A needs to know the permission could still go through. A sees “" + message + "”");
  return message;
}

function purchasePermission(c: Context): Step[] {
  const { a, b, sites } = c;
  const check: Stops = asked => unlimitedPermission(a.address)(asked);
  let token!: Token, relay!: RelayState, firstMessage = "";
  const wait = { timeout: PAGE_MS };
  const button = () => a.page.locator('[data-testid="authorize-step-action"]:not([disabled]):not([aria-disabled="true"])');
  const alert = () => a.page.getByTestId("authorize-step-error");
  async function readAnswer(s: StepTools, retry: boolean) {
    const { page } = a;
    const old = retry ? await alert().elementHandle(wait) : null;
    await button().click(wait);
    try {
      if (old) await old.waitForElementState("hidden", wait);
      await button().waitFor(wait);
      await alert().waitFor(wait);
      const message = await text(page, "authorize-step-error");
      s.note("After Authorize A sees “" + message + "”");
      await s.shot("The answer to " + (retry ? "the second" : "the first") + " Authorize");
      await page.waitForTimeout(1000);
      if (await pay(page).count() || await page.getByTestId("buy-modal-complete").isVisible())
        throw new Error("The purchase completed or the Shop offered payment");
      const expected = retry && relay.signed.length === 2 ? 2 : 1;
      checkCounts(c, relay, expected);
      if (expected === 2 && (relay.signed[0]!.to !== relay.signed[1]!.to || relay.signed[0]!.call !== relay.signed[1]!.call))
        throw new Error("The second permission changed its contract, spender or amount");
      return message;
    } catch (e) {
      const shown = await page.getByRole("dialog").innerText({ timeout: 1500 }).catch(() => "No purchase dialog");
      throw new Error("A sees “" + shown.replace(/\s+/g, " ").trim() + "”. " + (e as Error).message);
    } finally {
      await old?.dispose();
      if (retry) s.note(permissionRetry("", a.wallet.wanted.length - relay.before - 1, relay.signed.map(r => r.nonce)));
    }
  }
  return [
    {
      name: "A starts on Sepolia with disposable local wallets. The relay is simulated in every tab",
      actor: "A", part: "given", async run() {
        if (c.gas || !b.wallet.holds || a.mail || b.mail || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(sites))
          throw new Error("The signed resale requires two held local wallets");
        relay = await isolateRelay(a, sites, "11r");
      },
    },
    holds(c, b, t => token = t),
    ...onSale({ ...c, gas: false }, b, () => token, "1").map(step => ({ ...step, name: "Simulated signed listing. " + step.name })),
    {
      name: "Simulate B's collection permission and show A 5 MANA with no Marketplace permission", actor: "Staged", part: "given",
      async run() {
        await seesApproval(a, AMOY, { contract: token.contract, owner: b.address, operator: MARKETPLACE });
        await seesMana(a.page, a.address, parseEther("5"));
        await seesAllowance(a, MARKETPLACE, 0n, AMOY);
      },
    },
    {
      name: "A selects Buy for 1 MANA, then Authorize. The simulated relay loses the reply to the unlimited MANA permission",
      actor: "A", part: "when", asks: [check], async run(s) {
        await startTokenPurchase(a.page, sites, token, "1", s);
        await button().waitFor(wait);
        checkCounts(c, relay, 0);
        firstMessage = await readAnswer(s, false);
      },
    },
    {
      name: "A sees that the permission may still go through. No fee or purchase is offered",
      actor: "A", part: "then", onFailure: "goes on", async run() { return purchaseWarning(firstMessage); },
    },
    {
      name: "Advance only A’s page three minutes. Authorize again. Any second unlimited MANA permission must use the same nonce and spender. Simulate high fees if retried. No payment or purchase",
      actor: "A", part: "when", asks: [{ maybe: check }], async run(s) {
        await a.page.clock.setFixedTime(new Date(Date.now() + 180_000));
        checkCounts(c, relay, 1);
        return purchaseWarning(await readAnswer(s, true));
      },
    },
  ];
}

type Seed = ReturnType<typeof import("./local-acceptance.mts").acceptanceSeed>;
export function withOfferSeed(s: Scenario, seed: Seed): Scenario {
  return { ...s, pending: seed.pending, steps: c => polygonSteps(c, "18n", seed) };
}

function polygonSteps(c: Context, id: Id, seed?: Seed): Step[] {
  let armed: Awaited<ReturnType<Seed["arm"]>> | undefined;
  if (id === "11r") return purchasePermission(c);
  const { a, b } = c;
  const local = id === "18n";
  const settings = id === "21j";
  const buy = id === "11o" || id === "11p";
  const accept = id.startsWith("18");
  const cancel = id === "17f";
  const remove = id === "15g";
  const approve = id.startsWith("16");
  const price = "1";
  const replies = relayScript(id);
  let page: Page, relay: RelayState, token!: Token, start = 0n;
  let openOrder: Awaited<ReturnType<typeof watchOldOrder>>;
  let nonce = 8n, nonceReads = 0;
  let advanced = false, firstWarning = "";
  const stageNonce = async (contract: string) => {
    const data = encodeFunctionData({ abi: parseAbi(["function getNonce(address) view returns (uint256)"]), args: [a.address] });
    await seesOnChain(a, AMOY, (to, input) => {
      if (to !== contract.toLowerCase() || input.toLowerCase() !== data) return null;
      nonceReads++;
      return toHex(nonce, { size: 32 });
    });
  };
  const steps: Step[] = [{
    name: local ? "A starts on Sepolia with the real local relay. Only the lost reply is simulated" :
      "A starts on Sepolia. A simulated relay intercepts requests in every tab and after a reload",
    part: "given", actor: "A", async run() {
      if ((buy || local) && !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(c.sites)) throw new Error("Old orders and the real relay require the local Shop");
      if (c.gas !== local) throw new Error("Wrong run mode for the Polygon case");
      page = a.page;
      relay = await isolateRelay(a, c.sites, id, local ? body => {
        if (!armed) throw new Error("Missing local offer");
        armed.post(body);
      } : undefined);
    },
  }];
  if (local) steps.push({
    name: "B has one real 1 MANA offer on A's free wearable on local Amoy", actor: "Chain", part: "given",
    async run() {
      if (!seed) throw new Error("Missing local offer seed");
      armed = await seed.arm(c);
      token = { contract: c.item.contract, tokenId: "1" };
      start = armed.fromBlock;
    },
  });
  else if (buy) steps.push({
    name: "B has an old local order for 1 MANA. A's MANA balance, permission and contract nonce 8 are simulated. " + priceNotice, part: "given", actor: "Staged",
    async run() {
      token = await oldOrder(c, b, price);
      openOrder = await watchOldOrder(c, id, token);
      await seesMana(page, a.address, parseEther("5"));
      await seesAllowance(a, orders, parseEther(price), AMOY);
      await stageNonce(orders);
    },
  });
  else if (settings) steps.push({
    name: "A sees a simulated permission to spend 1 MANA", part: "given", actor: "Staged",
    run: () => seesAllowance(a, MARKETPLACE, parseEther(price), AMOY),
  });
  else {
    steps.push(holds(c, approve || cancel ? b : a, t => token = t));
    const staged = (step: Step) => ({ ...step, name: "Simulated in the Shop. " + step.name });
    if (accept || cancel) steps.push(...offered(c, cancel ? a : b, cancel ? b : a, () => token, price).map(staged));
    if (remove) steps.push(...onSale(c, a, () => token, price).map(staged));
    if (accept || approve) steps.push({
      name: accept ? "The collection permission and B's spending permission are simulated" : "A sees a simulated balance and no MANA permission",
      actor: "Staged", part: "given", async run() {
        if (accept) {
          await seesApproval(a, AMOY, { contract: token.contract, owner: a.address, operator: MARKETPLACE });
          await seesAllowance(a, MARKETPLACE, parseEther(price), AMOY, b);
          await seesMana(page, b.address, parseEther("5"));
        } else {
          await seesAllowance(a, MARKETPLACE, 0n, AMOY);
          await seesMana(page, a.address, parseEther("5"));
        }
      },
    });
    if (id === "20p") steps.push({
      name: "Only the page sees a simulated 2 POL, fee and contract nonce, initially 8", part: "given", actor: "Staged",
      async run() {
        await simulateFee(c, id, () => relay.signed.at(-1));
        await stageNonce(token.contract);
      },
    });
  }
  const check: Stops = asked => {
    if (buy) {
      const [asset, number, cost] = asked.call?.args ?? [];
      if (asked.by?.chain !== AMOY.chain.id || asked.by.from.toLowerCase() !== a.address.toLowerCase() || asked.contract?.toLowerCase() !== orders.toLowerCase() ||
          asked.call?.name !== "executeOrder" || String(asset).toLowerCase() !== token.contract.toLowerCase() ||
          String(number) !== token.tokenId || cost !== parseEther(price) || !asked.what.endsWith("with a signature")) throw new Error("Unexpected old order");
      return asked.what;
    }
    if (id === "16k") {
      if (asked.by?.chain !== AMOY.chain.id || asked.by.from.toLowerCase() !== a.address.toLowerCase() ||
          !asked.what.endsWith("with a signature")) throw new Error("Unexpected MANA approval request");
      return letsSpendMana(MARKETPLACE, price, price)(asked);
    }
    const test = local ? acceptsSeed(c, token) : settings ? stopsMana(MARKETPLACE) :
      approve ? letsSpendMana(MARKETPLACE, price) : accept ? onlyOf(b, token, accepts("offer", [{ asset: token, price }], false)) :
      remove || cancel ? onlyOf(a, token, cancels(token)) : transfers(token, a.address, b.address);
    return test(asked);
  };
  const review = async (tab: Page) => {
    await tab.goto(tokenUrl(c.sites, token));
    await tab.getByTestId("owner-transfer").click({ timeout: PAGE_MS });
    const form = tab.getByTestId("shop-transfer");
    await form.getByLabel("Recipient address").fill(b.address);
    await form.getByRole("button", { name: "Continue", exact: true }).click();
    const go = tab.getByTestId("shop-transfer-confirm").getByRole("button", { name: "Transfer", exact: true });
    await go.waitFor({ timeout: PAGE_MS });
    return go;
  };
  if (id === "20t" || id === "20u" || id === "20x") {
    const full = async () => page.evaluate(() => {
      const write = Storage.prototype.setItem;
      const stats = { refused: 0 };
      Storage.prototype.setItem = function(key, value) {
        if (this === localStorage && key.startsWith("dcl-shop-attempt")) {
          stats.refused++;
          throw new DOMException("Full", "QuotaExceededError");
        }
        write.call(this, key, value);
      };
      Object.assign(window, { __attemptWrites: stats });
    });
    steps.push({
      name: id === "20t" ? "Simulate inaccessible browser storage when A confirms the transfer" :
        id === "20u" ? "Simulate a browser without Web Locks" :
          "Simulate a full store that still allows reads before A confirms",
      part: "when", actor: "A", async run() {
        const go = await review(page);
        if (id === "20x") await full();
        else await page.evaluate(storage => {
          if (storage) Object.defineProperty(window, "localStorage", {
            get() { throw new DOMException("Unavailable", "SecurityError"); },
          });
          else Object.defineProperty(navigator, "locks", { value: undefined });
        }, id === "20t");
        await go.click({ timeout: PAGE_MS });
      },
    }, {
      name: "A sees why the browser cannot send it. No signature, relay request or wallet payment",
      part: "then", actor: "A", async run() {
        const text = await blockedTransfer(page, id);
        await page.waitForTimeout(750);
        if (id === "20x" && !await page.evaluate(() =>
          (window as unknown as { __attemptWrites?: { refused: number } }).__attemptWrites?.refused))
          throw new Error("The browser did not attempt the simulated storage write");
        return text + " " + checkCounts(c, relay, 0);
      },
    });
    return steps;
  }
  let stale!: Locator;
  if (id === "20s" || id === "20l") steps.push({
    name: "A reviews the same transfer in a second tab before the simulated loss", part: "given", actor: "A",
    async run() { stale = await a.inTransferTab!(review); },
  });
  const transfer = async (s: StepTools, reopen: boolean) => {
    if (reopen) await page.goto(tokenUrl(c.sites, token));
    if (reopen || id !== "20n" || reopenTransfer(page.url(), tokenUrl(c.sites, token)))
      await page.getByTestId("owner-transfer").click({ timeout: PAGE_MS });
    await sendTo(page, b.address, s);
  };
  const press = async (s: StepTools) => {
    if (buy) {
      await openOrder(s);
      await page.getByTestId("order-buy").click({ timeout: PAGE_MS });
    } else if (accept) await acceptOffer(page, c.sites, token, price, s, false);
    else if (cancel) await cancelOffer(page, c.sites, token, s, false);
    else if (remove) {
      await ownerAction(page, c.sites, token, "owner-remove", s);
      await removeListing(page, s, false);
    } else if (approve) {
      await page.goto(tokenUrl(c.sites, token));
      await page.getByTestId("cta-make-offer").click({ timeout: PAGE_MS });
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Offer amount").fill(price);
      await dialog.getByRole("button", { name: "Send offer", exact: true }).click();
      await dialog.getByRole("button", { name: "Authorize", exact: true }).click({ timeout: PAGE_MS });
    } else if (settings) {
      await page.goto(c.sites + "/shop/settings");
      const row = page.getByTestId("authorization").filter({ has: page.locator('a[href*="' + MARKETPLACE + '" i]') }).filter({ hasText: /MANA/ });
      await row.getByRole("button", { name: /^Turn off / }).click({ timeout: PAGE_MS });
    } else await transfer(s, true);
  };
  const action = buy ? "buys B's old order" : accept ? "accepts B's offer" : remove ? "removes the listing" :
    cancel ? "cancels the offer" : settings ? "turns the permission off" : approve ? "authorizes MANA" : "transfers the wearable to B";
  steps.push({
    name: id === "11p" ? "A buys B's old order. The simulated relay loses the reply" :
      buy ? "A buys an old listing and reloads before the simulated relay answers" :
      id === "20l" ? "A confirms the same transfer in both tabs before the first simulated relay reply" :
      local ? "A accepts B's offer. Simulate losing the successful local reply" :
      `A ${action}. Simulated relay response: ${replies[0]}`, actor: "A", part: "when", asks: [check],
    async run(s) {
      try {
        await press(s);
        if (id === "11o" || id === "20l") {
          await s.wait("the simulated relay to receive the signed request", async () => relay.posts === 1 ? true : undefined, PAGE_MS);
          if (buy) await page.reload({ waitUntil: "domcontentloaded" });
          else await a.inTransferTab!(async () => {
            await stale.click({ timeout: PAGE_MS });
            const message = await blockedTransfer(stale.page(), id);
            const original = a.page;
            try {
              a.page = stale.page();
              await s.shot(message + " " + checkCounts(c, relay, 1, 0));
            } finally { a.page = original; }
            await stale.page().getByRole("button", { name: "Try again", exact: true }).click();
            await stale.waitFor({ timeout: PAGE_MS });
            checkCounts(c, relay, 1, 0);
          });
        }
      } finally { relay.release(); }
      await s.wait("the relay request to end", async () => relay.finished === 1 ? true : undefined, PAGE_MS);
      if (id === "11o") await buyButton(page).waitFor({ timeout: PAGE_MS });
      else if (id === "16k") {
        const dialog = page.getByRole("dialog");
        firstWarning = await offerMessage(dialog);
        s.note("After the simulated timeout A sees “" + firstWarning + "”");
        if (!firstWarning || /nothing was sent|nothing went out/i.test(firstWarning) || await pay(page).count())
          throw new Error("The earlier approval may still go through. A sees “" + await dialog.innerText() + "”");
      } else await uncertain(page, id);
      return checkCounts(c, relay, 1);
    },
  });
  if (id === "20s") steps.push({
    name: "Confirming the older review asks A to review again without a second send", part: "then", actor: "A",
    run: () => a.inTransferTab!(async () => {
      await stale.click({ timeout: PAGE_MS });
      const message = await blockedTransfer(stale.page(), "20s");
      await stale.page().getByRole("button", { name: "Try again", exact: true }).click();
      await stale.waitFor({ timeout: PAGE_MS });
      return message + " " + checkCounts(c, relay, 1);
    }),
  });
  if (id === "20p") steps.push({
    name: "The simulated nonce moves from 8 to 9. The press that discovers this explains it and sends nothing",
    actor: "A", part: "then", async run() {
      const go = await review(page);
      const before = nonceReads;
      nonce = 9n;
      await go.click();
      const text = await uncertain(page, "20p");
      if (nonceReads === before) throw new Error("The earlier transfer was not checked");
      advanced = true;
      return text + " " + checkCounts(c, relay, 1);
    },
  });
  if (id === "11p" || id === "11o") {
    const panel = () => page.getByTestId("order-unknown");
    const again = () => panel().getByRole("button", { name: "Check again", exact: true });
    const checkOpen = async () => {
      await page.getByRole("dialog", { name: /^Check your last try — / }).getByTestId("order-unknown").waitFor({ timeout: PAGE_MS });
      await onlyButtons(panel(), ["Close", "Check again"]);
      const text = (await panel().locator("p").innerText()).trim();
      if (!name || text !== earlierOrder(name) || await pay(page).count())
        throw new Error("While the earlier purchase is open A sees “" + text + "”");
    };
    let name = "";
    const read = async (s: StepTools, click: Locator) => {
      const before = nonceReads;
      await click.click({ timeout: PAGE_MS });
      await s.wait("the order contract's nonce to be read again", async () => nonceReads > before || undefined, PAGE_MS);
    };
    steps.push({
      name: "A tries the old order again. Only Close and Check again are offered while the simulated node is behind at nonce 7",
      actor: "A", part: "when", async run(s) {
        if (relay.signed[0]?.nonce !== 8n) throw new Error("The earlier order did not use the staged nonce");
        if (id === "11p") await panel().getByRole("button", { name: "Close", exact: true }).click({ timeout: PAGE_MS });
        await page.goto(tokenUrl(c.sites, token));
        await buyButton(page).click({ timeout: PAGE_MS });
        const modal = page.getByRole("dialog").filter({ has: page.getByTestId("order-buy") });
        await modal.waitFor({ timeout: PAGE_MS });
        name = (await modal.getByTestId("order-asset").locator("span[title]").first().getAttribute("title", { timeout: PAGE_MS })) ?? "";
        nonce = 7n;
        await read(s, page.getByTestId("order-buy"));
        await checkOpen();
        return await panel().innerText() + ". " + checkCounts(c, relay, 1);
      },
    }, {
      name: "Check again only reads the network. The simulated nonce is still 7 and the warning stays",
      actor: "A", part: "then", async run(s) {
        await read(s, again());
        await page.waitForTimeout(500);
        await checkOpen();
        return checkCounts(c, relay, 1);
      },
    }, {
      name: "Check again reads simulated nonce 9. Back at review, A sends nothing",
      actor: "A", part: "then", async run(s) {
        nonce = 9n;
        await read(s, again());
        await page.getByTestId("order-buy").waitFor({ timeout: PAGE_MS });
        await panel().waitFor({ state: "hidden", timeout: PAGE_MS });
        return checkCounts(c, relay, 1);
      },
    });
  }
  if (id === "16k") steps.push({
    name: "After the simulated timeout the Shop warns that the permission may still go through",
    actor: "A", part: "then", onFailure: "goes on", async run() {
      if (!uncertainText(id).test(firstWarning)) throw new Error("The permission could still go through. A sees “" + firstWarning + "”");
      return firstWarning;
    },
  });
  const retry = (run: Step["run"]): Step["run"] => id !== "20o" ? run : s => a.inTransferTab!(async tab => {
    page = tab;
    return run(s);
  });
  if (replies.length > 1) steps.push({
    name: id === "16k" ? "Advance only A’s page clock three minutes. Press Authorize again and Try again once if warned. Compare the signature nonces before the simulated high-fee refusal" :
      id === "20q" ? "A tries again. The simulated relay now reports an unknown result (409)" :
      "A retries " + (id === "20o" ? "in another tab" : id === "20n" ? "after reloading" : id === "20p" ? "after the simulated nonce reaches 9" : "on this page") +
        ". Simulate high fees with explicit confirmation that this try wasn't sent",
    actor: "A", part: "when", asks: [check],
    run: retry(async s => {
      if (id === "16k") {
        checkCounts(c, relay, 1);
        await page.clock.setFixedTime(new Date(Date.now() + 180_000));
        const dialog = page.getByRole("dialog");
        const warned = dialog.getByTestId("shop-offer-warned");
        const authorize = dialog.getByRole("button", { name: "Authorize", exact: true });
        let warning = "";
        try {
          await authorize.waitFor({ timeout: PAGE_MS });
          if (await pay(page).count()) throw new Error("Payment was offered before retrying");
          checkCounts(c, relay, 1);
          await authorize.click({ timeout: PAGE_MS });
          await s.wait("the second Authorize to show a warning or ask the wallet", async () => {
            if (await warned.isVisible()) warning = (await warned.innerText()).replace(/\s+/g, " ").trim();
            return (warning || relay.signed.length > 1 || a.cut.length > 0) ? true : undefined;
          }, PAGE_MS);
          await retryWarning(warned, warning, () => { checkCounts(c, relay, 1); }, s.shot);
          await s.wait("the wallet to sign after Authorize", async () => {
            if (a.cut.length) throw new Error("An unexpected request was stopped");
            return relay.signed.length > 1 || undefined;
          }, PAGE_MS);
        } catch (e) {
          const seen = await dialog.innerText({ timeout: 1500 }).catch(() => "No offer dialog");
          throw new Error("The retry stopped at “" + seen.replace(/\s+/g, " ").trim() + "”. " + (e as Error).message);
        } finally {
          s.note(permissionRetry(warning, a.wallet.wanted.length - relay.before - 1, relay.signed.map(r => r.nonce)));
        }
      } else {
        if (id === "20n") await page.reload();
        else if (id !== "20o" && !advanced) await page.getByTestId("shop-transfer-unknown").getByRole("button", { name: "Close", exact: true }).click();
        await transfer(s, id === "20o" || advanced);
      }
      await s.wait("the second simulated request to finish", async () => relay.finished === 2 ? true : undefined, PAGE_MS);
      const [first, second] = relay.signed;
      if (!first || !second || first.call !== second.call || first.to !== second.to ||
          (advanced ? first.nonce !== 8n || second.nonce !== 9n : first.nonce !== second.nonce)) throw new Error("The attempts did not match the same transfer and expected nonces");
      if (advanced) await pay(page).waitFor({ timeout: PAGE_MS });
      else if (id === "16k") {
        const dialog = page.getByRole("dialog");
        const text = await offerMessage(dialog);
        if (!uncertainText(id).test(text) || await pay(page).count())
          throw new Error("After the simulated high-fee refusal A sees “" + await dialog.innerText() + "”");
        return text;
      } else await uncertain(page, id);
    }),
  });
  steps.push({
    name: local ? "One acceptance on local Amoy gives B the wearable. No wallet payment after the simulated lost reply" :
      id === "20p" ? "Only after the simulated nonce change can A pay. A chooses Try again later" :
      "No tab offers payment, switches networks or automatically retries the simulated request",
    actor: "A", part: "then", async run() {
      if (local) await oneAcceptance(c, token, relay, start, seed!.relay);
      if (advanced) await page.getByRole("button", { name: "Try again later", exact: true }).click();
      await page.waitForTimeout(1000);
      for (const tab of a.context.pages()) if (await pay(tab).isVisible()) throw new Error("Pay the fee yourself is still offered");
      return checkCounts(c, relay, replies.length);
    },
  });
  return steps;
}

export const POLYGON: Scenario[] = (Object.keys(titles) as Id[]).map(id => ({
  id: "UC-" + id, uc: "UC-" + id, title: titles[id], polygonFirst: true, unfilmed: true,
  roles: { a: "uses the Shop from Sepolia", b: "the other account" },
  ...(id === "11o" || id === "11p" || id === "11r" || id === "18n" ? { localOnly: true } : {}),
  ...(id === "18n" ? { pending: async () => "Select UC-18n alone with --spend-gas on the isolated local forks" } : {}),
  steps: c => polygonSteps(c, id),
}));
