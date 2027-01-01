import { encodeFunctionData, erc20Abi, erc721Abi, keccak256, parseAbi, parseEther, stringToHex, toHex, type Hex } from "viem";
import type { Dialog, Locator, Page } from "playwright-core";
import { enterAccount, leaveAccount } from "./actor.mts";
import { cancelCall } from "./direct.mts";
import type { StepTools, Stops } from "./evidence.mts";
import { holds, offered, onSale } from "./given.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { checkFee, checkGuide, simulateFee } from "./polygon-fee.mts";
import { oldOrder, orders } from "./polygon-local.mts";
import { priceNotice, watchOldOrder } from "./polygon-price.mts";
import { isolateRelay, type RelayState } from "./polygon-relay.mts";
import { PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { cancelOffer, ownerAction, removeListing, reviewListing, sendTo, tokenRecord, tokenUrl, type Token } from "./shop.mts";
import { seesAllowance, seesMana, seesOnChain } from "./stage.mts";
import { lastOf, onlyOf } from "./staged.mts";
import { cancels, letsSell, letsSpendMana, MARKETPLACE, transfers } from "./stops.mts";

const titles = {
  "11q": "Buy an old listing: retry a MANA permission after a lost wallet reply. " + priceNotice,
  "13h": "Put an item up for sale: retry the collection permission after a lost wallet reply",
  "15h": "Remove a listing after a lost wallet reply",
  "15i": "Remove an old listing after a lost wallet reply",
  "15j": "Remove a replacement listing while an earlier removal may still go through",
  "16l": "Make an offer: retry a MANA permission after a lost wallet reply",
  "17g": "Cancel an offer after a lost wallet reply",
  "20v": "Transfer an item after a lost wallet reply",
  "20w": "Transfer an item: an email account checks an earlier attempt",
  "20y": "Transfer an item: another account signs in while the relay answers",
  "20z": "Transfer an item: the account changes after Try again",
};
type Id = keyof typeof titles;
const wait = { timeout: PAGE_MS };
const oldRemoval = (id: Id) => id === "15i" || id === "15j";
const walletAdvice = " If it's pending in your wallet, cancel it there first.";
export const doubleFee = "If your last try also goes through, you may pay the network fee twice.";
export const earlierOrder = (name: string) =>
  `Your last try to buy ${name} may still go through, so you can't buy it again yet. Look in My Items, or check again later. Other listings aren't affected.`;

export function warning(id: Id) {
  if (id === "15j") return "We couldn't confirm an earlier try to remove another listing of this item. It may still go through and remove this one too. Check My items first. If this listing is still for sale, you can try again.";
  if (id === "15h" || id === "15i") return "We couldn't confirm your last try to remove this listing. Check My items first. If the item is still for sale, you can try again." +
    (id === "15i" ? " If the last try also goes through, it could remove a newer listing of this item too." : "");
  const action = id.startsWith("20") || id === "17g" ? "check My items" : "wait a few minutes";
  return `We couldn't confirm your last try. It may still go through, so ${action} before you try again.` + (id === "20w" ? "" : walletAdvice);
}

export function transferOutcome(title: string, text: string, direct: boolean) {
  const advice = direct ? "Check your wallet's activity, and whether it's still in My items, before you try again." :
    "Check whether it's still in My items before you try again.";
  if (title !== (direct ? "Check your wallet" : "Check your items") ||
      !/^We couldn't tell whether the transfer of .+ went out\. /.test(text) || !text.includes(advice) || (!direct && /wallet/i.test(text)))
    throw new Error("After the missing transfer reply A sees “" + title + " — " + text + "”");
}

const words = async (view: Locator) => (await view.innerText()).replace(/\s+/g, " ").trim();
export async function transferMessage(page: Page, direct: boolean) {
  const title = direct ? "Check your wallet" : "Check your items";
  const dialog = page.getByRole("dialog", { name: new RegExp("^" + title + "(?: — |$)") });
  const panel = dialog.getByTestId("shop-transfer-unknown");
  await panel.waitFor(wait);
  transferOutcome(title, await words(panel.locator("p").first()), direct);
  if (!direct && /wallet/i.test(await words(dialog))) throw new Error("The relay's missing reply points to the wallet");
}

export async function onlyButtons(panel: Locator, names: string[]) {
  for (const name of names) await panel.getByRole("button", { name, exact: true, disabled: false }).waitFor(wait);
  if (await panel.getByRole("button").count() !== names.length) throw new Error("Unexpected actions on “" + await words(panel) + "”");
}

// The browser's attempt record, before a wallet has returned a hash. Only hashes of the call go into storage.
// A relay attempt still has a pinned contract nonce and follows a different retry rule.
type Prior = { to: Hex; data: Hex; subject: string; operation?: string };
export function walletAttempt(from: Hex, prior: Prior, now: number) {
  const subject = keccak256(stringToHex([AMOY.chain.id, prior.to.toLowerCase(), from.toLowerCase(), prior.subject].join(":"))).slice(2);
  const exact = keccak256(prior.data);
  return { prefix: "dcl-shop-attempt:v1:" + subject + ":", value: JSON.stringify({ route: "wallet", call: prior.operation ?? exact, exact, at: now }) };
}

async function previous(c: Context, id: Id, token: Token): Promise<Prior> {
  const { a, b } = c;
  const collection = token.contract as Hex;
  if (id === "13h") return { to: collection, subject: "setapprovalforall:" + MARKETPLACE.toLowerCase(),
    data: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [MARKETPLACE, true] }) };
  if (id === "11q" || id === "16l") {
    const spender = id === "11q" ? orders : MARKETPLACE;
    return { to: AMOY.mana, subject: "approve:" + spender.toLowerCase(), operation: "approve",
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, parseEther("1")] }) };
  }
  if (oldRemoval(id)) {
    const order = (await tokenRecord(c.sites, token))?.order as { id?: string } | null;
    if (!order?.id) throw new Error("Missing old order identifier");
    const data = encodeFunctionData({ abi: parseAbi(["function cancelOrder(address,uint256)"]), args: [collection, BigInt(token.tokenId)] });
    const reviewed = id === "15j" ? keccak256(stringToHex("earlier:" + order.id)) : order.id.toLowerCase();
    return { to: orders, data, subject: "cancelorder:" + collection.toLowerCase() + ":" + token.tokenId,
      operation: keccak256(data) + ":" + reviewed };
  }
  if (id === "15h" || id === "17g") {
    const signed = lastOf(a, token);
    if (!signed) throw new Error("Missing staged trade");
    const data = cancelCall(signed.signer, signed.trade);
    return { to: MARKETPLACE, data, subject: data.toLowerCase() };
  }
  return { to: collection, subject: "transfer:" + token.tokenId,
    data: encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [a.address, b.address, BigInt(token.tokenId)] }) };
}

const finishing = "Finishing the last request…";
export function otherTransfer(text: string, busy: boolean) {
  const outcome = /wallet|check your items|couldn't tell|transfer complete|try again|view transaction|nothing was sent|still confirming|went out|something went wrong/i;
  if (outcome.test(text) || !(busy ? text.includes(finishing) : /You don't own .+, so you can't transfer it\./.test(text)))
    throw new Error("The new account sees “" + text + "”");
}

// Both wallets have signed in through the site in this tab. The wallet changes account without navigating away.
async function changeDuringTransfer({ a, b }: Context, s: StepTools, release: () => void) {
  const dialog = a.page.getByTestId("shop-transfer");
  if (!a.useWallet || !b.wallet.holds || b.wallet.chainId() !== SEPOLIA.chain.id) throw new Error("B needs its held wallet on Sepolia");
  delete b.wallet.locked;
  a.useWallet(b.wallet);
  // Activating a saved account can ask to reload. Stay with the request the dialog is holding.
  const stay = (prompt: Dialog) => {
    if (prompt.type() !== "beforeunload") a.cut.push("Unexpected browser dialog during account change");
    void prompt.dismiss().catch(() => a.cut.push("Could not stay on the transfer"));
  };
  a.page.on("dialog", stay);
  try {
    await a.page.evaluate(address => {
      (window as unknown as { __e2eWalletEmit(event: string, accounts: string[]): void }).__e2eWalletEmit("accountsChanged", [address]);
    }, b.address);
    await dialog.getByRole("progressbar", { name: finishing, exact: true }).waitFor(wait);
  } finally { a.page.off("dialog", stay); }
  otherTransfer(await words(dialog), true);
  const watcher = await a.page.evaluateHandle(() => {
    const selector = '[data-testid="shop-transfer"]';
    const result = /^(?:shop-transfer-(?:pending|unknown|done|pays|warned|address))$/;
    let leaked = false;
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if ([node, ...node.querySelectorAll("[data-testid]")].some(n => result.test(n.getAttribute("data-testid") ?? ""))) leaked = true;
      }
      const text = document.querySelector(selector)?.textContent ?? "";
      if (/check your items|check your wallet|transfer complete|something went wrong|couldn't tell/i.test(text)) leaked = true;
    });
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); return leaked; };
  });
  try {
    await s.shot("B sees only “" + finishing + "”", false);
    release();
    const blocked = dialog.getByTestId("shop-transfer-blocked");
    await onlyButtons(blocked, ["Close"]);
    otherTransfer(await words(dialog), false);
    s.note("B sees “" + await words(blocked) + "”");
    if (await watcher.evaluate(stop => stop())) throw new Error("B saw A's transfer details while the dialog changed");
  } finally { await watcher.dispose(); }
}

function stepsFor(c: Context, id: Id): Step[] {
  const { a, b, sites } = c;
  const email = id === "20w", sale = id === "13h", buy = id === "11q", offer = id === "16l", cancel = id === "17g";
  const remove = id === "15h" || oldRemoval(id);
  const dialog = sale ? "shop-sell" : buy ? "order" : offer ? "shop-offer" : cancel ? "shop-cancel-offer" : remove ? "shop-remove" : "shop-transfer";
  let openOrder: Awaited<ReturnType<typeof watchOldOrder>>;
  let token!: Token, prior!: Prior, relay!: RelayState, fee!: Awaited<ReturnType<typeof simulateFee>>;
  const switching = id === "20y" || id === "20z";
  let beforeB = 0;
  const checkB = () => {
    if (b.wallet.wanted.length !== beforeB || b.wallet.bound.length || b.wallet.submissions || b.cut.length ||
        b.wallet.chainId() !== SEPOLIA.chain.id) throw new Error("B's wallet was asked to act");
  };
  const steps: Step[] = [{
    name: "A starts on Sepolia. Only the simulated relay can receive requests", part: "given", actor: "A",
    async run() {
      if (c.gas || !!a.mail !== email || ((buy || oldRemoval(id)) && !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(sites)))
        throw new Error("Wrong account, site or run mode for the warning");
      relay = await isolateRelay(a, sites, id);
    },
  }];
  if (switching) steps.push({
    name: "B and then A sign in on the same tab, both on Sepolia", actor: "A", part: "given",
    async run(s) {
      if (!a.useWallet || !b.wallet.holds || a.address.toLowerCase() === b.address.toLowerCase()) throw new Error("Two distinct held wallets are required");
      await leaveAccount(a, a);
      await enterAccount(a, b, sites, s, true);
      await leaveAccount(a, b);
      await enterAccount(a, a, sites, s, true);
      if (a.wallet.signsIn || b.wallet.signsIn || a.wallet.chainId() !== SEPOLIA.chain.id || new URL(a.page.url()).origin !== sites)
        throw new Error("The sign-ins did not finish on the Shop with A on Sepolia");
      const account = a.page.getByRole("button", { name: /^Account: / }).first();
      await account.click(wait);
      const menu = await account.getAttribute("aria-controls");
      if (!menu) throw new Error("The account button does not identify its menu");
      const identity = a.page.locator(`[id="${menu}"] [title="${a.address}" i]`).first();
      await identity.waitFor(wait);
      await account.click(wait);
      await identity.waitFor({ ...wait, state: "hidden" });
      await s.shot("A is back on the Shop after checking the account menu");
      s.note("The Shop’s account menu shows A. Neither wallet is expecting another login.");
      beforeB = b.wallet.wanted.length;
      relay.before = a.wallet.wanted.length;
      checkB();
    },
  });
  if (buy || oldRemoval(id)) steps.push({
    name: buy ? "B has an old listing at 1 MANA. " + priceNotice :
      "A has an old listing at 1 MANA on the local fork", actor: buy ? "Staged" : "Chain", part: "given",
    async run() {
      token = await oldOrder(c, buy ? b : a, "1");
      if (buy) openOrder = await watchOldOrder(c, id, token);
    },
  });
  else steps.push(holds(c, offer || cancel ? b : a, t => token = t));
  if (id === "20y") {
    steps.push({
      name: "A transfers to B. While the simulated relay holds the reply, B sees Finishing the last request… and never sees how it ended",
      actor: "A", part: "when", asks: [asked => {
        if (asked.by?.chain !== AMOY.chain.id || asked.by.from.toLowerCase() !== a.address.toLowerCase() ||
            asked.call?.name !== "safeTransferFrom" || !asked.what.endsWith("with a signature")) throw new Error("Unexpected transfer request");
        return transfers(token, a.address, b.address)(asked);
      }],
      async run(s) {
        try {
          await ownerAction(a.page, sites, token, "owner-transfer", s);
          await sendTo(a.page, b.address, s);
          await s.wait("A's request at the simulated relay", async () => relay.posts === 1 || undefined, PAGE_MS);
          if (relay.finished || relay.signed[0]?.call !== (await previous(c, id, token)).data) throw new Error("The exact transfer was not held");
          await changeDuringTransfer(c, s, relay.release);
          checkB();
          count(1);
        } finally { relay.release(); }
      },
    });
    return steps;
  }
  const staged = (step: Step) => ({ ...step, name: "Simulated in the Shop. " + step.name });
  if (cancel) steps.push(...offered(c, a, b, () => token, "1").map(staged));
  if (id === "15h") steps.push(...onSale(c, a, () => token, "1").map(staged));
  steps.push({
    name: "Simulate an earlier wallet request with no reply" + (id === "15j" ? " to remove a different listing of this token" :
      sale ? " and no collection permission" :
      buy || offer ? ", 5 MANA and no spending permission" : "") + (email ? "" : ", plus 2 POL and a network fee"),
    actor: "Staged", part: "given", async run() {
      prior = await previous(c, id, token);
      if (sale) {
        const query = encodeFunctionData({ abi: erc721Abi, functionName: "isApprovedForAll", args: [a.address, MARKETPLACE] });
        await seesOnChain(a, AMOY, (to, data) => to === prior.to.toLowerCase() && data.toLowerCase() === query ? toHex(0, { size: 32 }) : null);
      } else if (offer || buy) {
        await seesMana(a.page, a.address, parseEther("5"));
        await seesAllowance(a, buy ? orders : MARKETPLACE, 0n, AMOY);
      }
      if (!email) fee = await simulateFee(c, id, () => ({ to: prior.to, call: prior.data }));
      if (new URL(a.page.url()).origin !== sites) throw new Error("A is not on the Shop");
      await a.page.evaluate(({ prefix, value }) => {
        if (Object.keys(localStorage).some(k => k.startsWith(prefix))) throw new Error("A previous request already exists");
        localStorage.setItem(prefix + crypto.randomUUID(), value);
      }, walletAttempt(a.address, prior, Date.now()));
    },
  });
  function count(n: number) {
    if (a.wallet.wanted.length !== relay.before + n || relay.posts !== n || relay.finished !== n || relay.signed.length !== n ||
        relay.switches || a.wallet.chainId() !== SEPOLIA.chain.id || a.wallet.submissions || a.wallet.bound.length || a.cut.length)
      throw new Error(`Expected ${n} signature and relay requests, no switch or payment. Got ${a.wallet.wanted.length - relay.before} wallet requests and ${relay.posts} relay requests`);
  }
  const open = async (s: StepTools) => {
    const { page } = a;
    if (buy || offer) {
      if (buy) {
        await openOrder(s);
        await page.getByTestId("order-buy").click(wait);
      } else {
        await page.goto(tokenUrl(sites, token));
        await page.getByTestId("cta-make-offer").click(wait);
        const form = page.getByRole("dialog");
        await form.getByLabel("Offer amount").fill("1");
        await form.getByRole("button", { name: "Send offer", exact: true }).click(wait);
        await form.getByRole("button", { name: "Authorize", exact: true }).click(wait);
      }
    } else if (cancel) await cancelOffer(page, sites, token, s, false);
    else if (remove) {
      await ownerAction(page, sites, token, "owner-remove", s);
      await removeListing(page, s, false);
    } else if (sale) {
      await ownerAction(page, sites, token, "owner-resell", s);
      await reviewListing(page, "1", s);
      await page.getByTestId("shop-sell-confirm").getByRole("button", { name: /^(Sell for|Put up for sale)/ }).click(wait);
      await page.getByTestId("shop-sell").getByRole("button", { name: "Authorize", exact: true }).click(wait);
    } else {
      await ownerAction(page, sites, token, "owner-transfer", s);
      await sendTo(page, b.address, s);
    }
    const modal = page.getByRole("dialog", { name: /^Check your last try(?: — |$)/ });
    const panel = modal.getByTestId(dialog + "-warned");
    await panel.waitFor(wait);
    const text = await words(panel.getByRole("alert"));
    if (text !== warning(id) || (email && /wallet/i.test(await words(modal)))) throw new Error("A sees “" + await words(modal) + "”");
    await onlyButtons(panel, ["Close", "Try again"]);
    if (await modal.getByRole("button", { name: /pay.*fee/i }).count()) throw new Error("A could pay before choosing to retry");
    count(0);
    return panel;
  };
  steps.push({
    name: "A sees the warning about the simulated lost reply before any signature. Close sends nothing",
    actor: "A", part: "when", async run(s) {
      const panel = await open(s);
      await s.shot(warning(id));
      await panel.getByRole("button", { name: "Close", exact: true }).click(wait);
      await panel.waitFor({ ...wait, state: "hidden" });
      count(0);
      return warning(id);
    },
  });
  if (email) return steps;
  steps.push({
    name: "A repeats the action and sees the warning again before signing", actor: "A", part: "when",
    async run(s) { await open(s); },
  });
  if (id === "20z") {
    steps.push({
      name: "A presses Try again. The wallet changes to B during the account read, before any signature or simulated relay request",
      actor: "A", part: "then", async run(s) {
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        let held = false;
        const request = a.wallet.request;
        a.wallet.request = async (req, ...rest) => {
          if (req.method === "eth_accounts" && !held) {
            held = true;
            await promise;
            return b.wallet.request(req, ...rest);
          }
          return request(req, ...rest);
        };
        try {
          await a.page.getByTestId("shop-transfer-warned").getByRole("button", { name: "Try again", exact: true }).click(wait);
          await s.wait("the wallet account read after Try again", async () => held || undefined, PAGE_MS);
          await a.page.getByTestId("shop-transfer").getByRole("progressbar").waitFor(wait);
          await changeDuringTransfer(c, s, resolve);
          checkB();
          count(0);
        } finally {
          resolve();
          a.wallet.request = request;
        }
      },
    });
    return steps;
  }
  const sign: Stops = asked => {
    if (asked.by?.chain !== AMOY.chain.id || asked.by.from.toLowerCase() !== a.address.toLowerCase() ||
        asked.contract?.toLowerCase() !== prior.to.toLowerCase() || !asked.what.endsWith("with a signature"))
      throw new Error("The retry asks another account or contract, or asks for gas");
    if (oldRemoval(id)) {
      const [asset, number] = asked.call?.args ?? [];
      if (asked.call?.name !== "cancelOrder" || String(asset).toLowerCase() !== token.contract.toLowerCase() ||
          String(number) !== token.tokenId) throw new Error("The retry removes a different order");
      return asked.what;
    }
    return (sale ? letsSell(token.contract) : offer || buy ? letsSpendMana(buy ? orders : MARKETPLACE, "1", "1") :
      remove || cancel ? onlyOf(a, token, cancels(token)) : transfers(token, a.address, b.address))(asked);
  };
  steps.push({
    name: "A chooses Try again once. The simulated relay refuses this request for high fees without sending it",
    actor: "A", part: "when", asks: [sign], async run(s) {
      await a.page.getByTestId(dialog + "-warned").getByRole("button", { name: "Try again", exact: true }).click(wait);
      await s.wait("one simulated refusal", async () => relay.finished === 1 || undefined, PAGE_MS);
      count(1);
      const signed = relay.signed[0]!;
      if (signed.to.toLowerCase() !== prior.to.toLowerCase() || signed.call.toLowerCase() !== prior.data.toLowerCase())
        throw new Error("The retry differs from the earlier call");
    },
  }, {
    name: "A sees that the fee could be paid twice and chooses Try again later without paying",
    actor: "A", part: "then", async run(s) {
      const panel = a.page.getByTestId(remove ? "shop-gasless-failed" : dialog + "-pays");
      await onlyButtons(panel, ["Try again later", "Pay the fee yourself"]);
      const alert = await words(panel.getByRole("alert"));
      if (!alert.includes("Network fees on Polygon are very high right now, so we can't cover this one. Nothing new was sent.") ||
          !alert.includes(doubleFee)) throw new Error("The fee warning says “" + alert + "”");
      if (!fee.estimates || !fee.balances) throw new Error("No simulated estimate or POL balance was read");
      checkFee(await words(panel.locator('[data-testid$="-fee"]').first()), false, false);
      await checkGuide(panel);
      await s.shot(alert);
      await panel.getByRole("button", { name: "Try again later", exact: true }).click(wait);
      await panel.waitFor({ ...wait, state: "hidden" });
      count(1);
      return alert;
    },
  });
  return steps;
}

export const RETRIES: Scenario[] = (Object.keys(titles) as Id[]).map(id => ({
  id: "UC-" + id, uc: "UC-" + id, title: titles[id], polygonFirst: true, unfilmed: true,
  roles: { a: id === "20y" ? "transfers an item" : "checks an earlier attempt", b: "the other account" },
  ...(id === "11q" || oldRemoval(id) ? { localOnly: true } : {}),
  ...(id === "20w" ? { email: true, staged: "Only this window sees the earlier attempt and, if needed, ownership of B's item." } : {}),
  steps: c => stepsFor(c, id),
}));
