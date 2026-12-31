import { encodeFunctionData, parseEther, toHex, type Hex } from "viem";
import type { Locator, Page } from "playwright-core";
import { CALLS } from "./asked.mts";
import { asCreator, finds, ON_SALE, type Made } from "./creator.mts";
import type { StepTools, Stops } from "./evidence.mts";
import { holds, offered, onSale } from "./given.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { bids, offeredToken, oldOrder, orders } from "./polygon-local.mts";
import { priceNotice, watchOldOrder } from "./polygon-price.mts";
import { isolateRelay, relayScript, type RelayState } from "./polygon-relay.mts";
import { PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { acceptOffer, cancelOffer, ownerAction, removeListing, sendTo, type Token } from "./shop.mts";
import { seesAllowance, seesApproval, seesMana } from "./stage.mts";
import { onlyOf } from "./staged.mts";
import { accepts, cancels, MARKETPLACE, stopsMana, transfers } from "./stops.mts";
import { WalletRefusal } from "./wallet.mts";

const titles = {
  "11k": "Buy an old listing: pay the fee when the service is down. " + priceNotice,
  "11l": "Buy an old listing below 1 MANA: cancel, then choose to pay. " + priceNotice,
  "11m": "Buy an old listing: the relay declines the price. " + priceNotice,
  "11n": "Buy an old listing below 1 MANA without enough POL. " + priceNotice,
  "15e": "Take down an old listing: try again later",
  "15f": "Take it down: the wallet can't switch networks",
  "17d": "Cancel an old bid: pay the fee",
  "17e": "Cancel an offer: decline the network switch, then try again",
  "18f": "Accept an offer: pay the fee when fees are high",
  "18g": "Accept an old bid: try again later",
  "18h": "Accept an offer: the POL balance changes",
  "18i": "Accept an offer: the fee can't be worked out",
  "18j": "Accept an offer: the call exceeds the relay's gas limit",
  "20h": "Transfer an item: try again later when fees are high",
  "20i": "Transfer an item: the network would reject it",
  "20j": "Transfer an item: too many fee-free requests",
  "21i": "Turn off a permission without enough POL",
  "23d": "Bring a listing into the Shop: try again later when removing the old one",
};
type Id = keyof typeof titles;
export const choiceIds = Object.keys(titles) as Id[];
const local = (id: Id) => id.startsWith("11") || ["15e", "17d", "18g", "23d"].includes(id);
const same = (value: unknown, want: string) => String(value).toLowerCase() === want.toLowerCase();
const pay = (panel: Locator) => panel.getByRole("button", { name: "Pay the fee yourself", exact: true });
const reasonFor = (id: Id) => {
  const [answer] = relayScript(id);
  if (!answer || answer === "minimum") return /This is priced too low for us to cover the network fee\./i;
  return answer === "high" ? /Network fees on Polygon are very high right now, so we can't cover this one\. Nothing was sent\./i : /isn.t available right now|can.t cover the network fee right now/i;
};

export function checkFee(text: string, short: boolean, unknown: boolean) {
  const words = text.replace(/\s+/gu, " ");
  const expected = unknown ? /couldn.t work out the network fee/i :
    short ? /about 0\.002 POL · you have 0(?![\d.])/i : /about 0\.002 POL · you have 2(?![\d.])/i;
  if (!expected.test(words) || /\$|\bUSD\b/i.test(words)) throw new Error("Unexpected Amoy network fee or balance: " + words);
}

type Call = { to: string; call: string };
const quantity = toHex(10_000_000_000n);
// The Shop multiplies the estimate by the next base fee plus the tip. No change to a transaction or to a wallet balance.
export async function simulateFee(c: Context, id: keyof typeof import("./polygon-relay.mts").scripts, expected: () => Call | undefined) {
  const { a } = c;
  const state = { short: ["11n", "18h", "21i"].includes(id), estimates: 0, balances: 0 };
  await a.page.route(url => AMOY.rpc.test(url.origin + url.pathname), async route => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    const rpc = req.postDataJSON();
    const answer = (result: unknown) => route.fulfill({ json: { id: rpc.id, jsonrpc: "2.0", result } });
    const error = (code: number, message: string) => route.fulfill({ json: { id: rpc.id, jsonrpc: "2.0", error: { code, message } } });
    const first = rpc.params?.[0];
    if (rpc.method === "eth_getBalance" && same(first, a.address)) {
      state.balances++;
      return answer(toHex(state.short ? 0n : parseEther("2")));
    }
    if (rpc.method === "eth_feeHistory") return answer({ baseFeePerGas: [quantity, quantity] });
    if (rpc.method === "eth_maxPriorityFeePerGas") return answer(quantity);
    if (rpc.method !== "eth_estimateGas" || !same(first?.from, a.address)) return route.fallback();
    const call = expected();
    if (!call || !same(first.to, call.to) || !same(first.data, call.call) || first.value !== "0x0") {
      a.cut.push("The estimate is for a different transaction");
      return route.abort();
    }
    state.estimates++;
    if (id === "18i") return error(-32000, "Fee estimate unavailable");
    if (id === "20i") return error(3, "execution reverted");
    return answer(toHex(100_000));
  });
  return state;
}

async function pressImport(page: Page) {
  await page.goto(new URL("/shop/activity?section=listings", page.url()).href);
  await page.getByTestId("shop-import-launcher").getByRole("button", { name: "Review and list" }).click({ timeout: PAGE_MS });
  const row = page.getByTestId("shop-import-row");
  await row.first().waitFor({ timeout: PAGE_MS });
  if (await row.count() !== 1 || !(await row.innerText()).includes(ON_SALE!)) throw new Error("Expected just the creator's classic MANA listing");
  const include = row.getByRole("checkbox");
  if (!await include.isChecked()) await include.click();
  await row.getByLabel("Price in Credits for " + ON_SALE).fill("100");
  await page.getByRole("button", { name: "List 1 item", exact: true }).click({ timeout: PAGE_MS });
}

export async function checkGuide(panel: Locator) {
  const more = panel.getByRole("link", { name: "Learn more (opens in a new tab)", exact: true });
  if (!await more.isVisible() || await more.getAttribute("target") !== "_blank" ||
      await more.getAttribute("href") !== "https://docs.decentraland.org/blockchain-integration/blockchain-integration/transactions-in-polygon")
    throw new Error("Learn more must open the Polygon transaction guide in another tab");
}

async function readChoice(panel: Locator, id: Id, short: boolean) {
  const later = short ? "Close" : ["11l", "11m"].includes(id) ? "Cancel" : "Try again later";
  const button = panel.getByRole("button", { name: later, exact: true });
  await button.waitFor({ timeout: PAGE_MS });
  const fee = panel.locator('[data-testid$="-fee"]').first();
  await fee.filter({ hasText: /POL|work out the network fee/i }).waitFor({ timeout: PAGE_MS });
  const words = await panel.innerText();
  if (!reasonFor(id).test(words)) throw new Error("The refusal does not explain the fee: " + words);
  checkFee(await fee.innerText(), short, id === "18i");
  await checkGuide(panel);
  if (short) {
    if (await panel.getByRole("button").count() !== 1 || await pay(panel).count()) throw new Error("With too little POL only Close should remain");
  } else await panel.getByRole("button", { name: "Pay the fee yourself", exact: true, disabled: false }).waitFor({ timeout: PAGE_MS });
  return button;
}

function stepsFor(c: Context, id: Id): Step[] {
  const { a, b } = c;
  const buy = id === "11k" || id === "11l" || id === "11m" || id === "11n", remove = id.startsWith("15"), cancel = id.startsWith("17"), accept = id.startsWith("18");
  const transfer = id.startsWith("20"), settings = id === "21i", importing = id === "23d";
  const old = local(id) && !importing;
  const low = id === "11l" || id === "11n";
  const price = low ? "0.5" : "1";
  const [answer] = relayScript(id);
  const paying = ["11k", "11l", "15f", "17d", "17e", "18f", "18i"].includes(id);
  const switchFails = id === "15f" || id === "17e";
  const failure = id === "20i" || id === "18j" || id === "20j";
  const target = buy ? "order-pays" : remove ? "shop-gasless-failed" : cancel ? "shop-cancel-offer-pays" :
    accept ? "shop-accept-pays" : transfer ? "shop-transfer-pays" : settings ? "authorization-pays" : "shop-import-pays";
  let openOrder: Awaited<ReturnType<typeof watchOldOrder>>;
  let token!: Token & { bid?: string }, item!: Made, relay!: RelayState, fee!: Awaited<ReturnType<typeof simulateFee>>;
  const call = (): Call | undefined => low ? { to: orders, call: encodeFunctionData({
    abi: CALLS, functionName: "executeOrder", args: [token.contract as Hex, BigInt(token.tokenId), parseEther(price)],
  }) } : relay.signed[0];
  const steps: Step[] = [{
    name: "A's wallet starts on Sepolia. Only the browser simulates the relay and Amoy fee reads",
    actor: "A", part: "given", async run() {
      if (c.gas || (local(id) && !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(c.sites))) throw new Error("This case cannot run here");
      relay = await isolateRelay(a, c.sites, id);
      fee = await simulateFee(c, id, call);
    },
  }];
  if (old) steps.push({
    name: buy || remove ? `${buy ? "B" : "A"} has a local old order for ${price} MANA${buy ? ". A's MANA and permission are simulated. " + priceNotice : ""}` :
      `${cancel ? "A" : "B"} has a real local bid of 1 MANA on the other's wearable`,
    part: "given", actor: "Chain", async run() {
      token = buy || remove ? await oldOrder(c, buy ? b : a, price) : await offeredToken(c, true, cancel ? b : a, cancel ? a : b);
      if (buy) {
        openOrder = await watchOldOrder(c, id, token);
        await seesMana(a.page, a.address, parseEther("5"));
        await seesAllowance(a, orders, parseEther(price), AMOY);
      }
    },
  });
  else if (importing) steps.push(finds(c, ON_SALE!, i => item = i));
  else if (settings) steps.push({ name: "Simulate the marketplace permission for 1 MANA", actor: "Staged", part: "given", run: () => seesAllowance(a, MARKETPLACE, parseEther(price), AMOY) });
  else {
    steps.push(holds(c, cancel ? b : a, t => token = t));
    const staged = (step: Step) => ({ ...step, name: "Simulated in the Shop. " + step.name });
    if (remove) steps.push(...onSale(c, a, () => token, price).map(staged));
    if (accept || cancel) steps.push(...offered(c, cancel ? a : b, cancel ? b : a, () => token, price).map(staged));
    if (accept) steps.push({
      name: "Simulate A's permission to sell and B's MANA and permission", part: "given", actor: "Staged",
      async run() {
        await seesApproval(a, AMOY, { contract: token.contract, owner: a.address, operator: MARKETPLACE });
        await seesAllowance(a, MARKETPLACE, parseEther(price), AMOY, b);
        await seesMana(a.page, b.address, parseEther("5"));
      },
    });
  }
  const check = (direct: boolean): Stops => asked => {
    if (asked.by?.chain !== AMOY.chain.id || !same(asked.by.from, a.address) || asked.what.endsWith("pay the gas") !== direct)
      throw new Error("Wrong account, network or payment method");
    if (old) {
      const [asset, number, value, data] = asked.call?.args ?? [];
      const ok = accept ? asked.call?.name === "safeTransferFrom" && same(asked.contract, token.contract) &&
        same(asset, a.address) && same(number, bids) && String(value) === token.tokenId && !!token.bid && same(data, token.bid) :
        same(asked.contract, cancel ? bids : orders) && same(asset, token.contract) && String(number) === token.tokenId &&
        (buy ? asked.call?.name === "executeOrder" && value === parseEther(price) : asked.call?.name === (cancel ? "cancelBid" : "cancelOrder"));
      if (!ok) throw new Error("The wallet request does not match the old order or bid");
      return asked.what;
    }
    const test = importing ? cancels(item) : settings ? stopsMana(MARKETPLACE) :
      accept ? onlyOf(b, token, accepts("offer", [{ asset: token, price }], direct)) :
      remove || cancel ? onlyOf(a, token, cancels(token, direct)) : transfers(token, a.address, b.address, direct);
    return test(asked);
  };
  const submit = async (s: StepTools) => {
    const { page } = a;
    if (buy) {
      await openOrder(s);
      if (id === "11l") relay.payAllowed = true;
      await page.getByTestId("order-buy").click({ timeout: PAGE_MS });
    } else if (remove || transfer) {
      await ownerAction(page, c.sites, token, transfer ? "owner-transfer" : "owner-remove", s);
      if (transfer) await sendTo(page, b.address, s);
      else await removeListing(page, s, false);
    } else if (cancel) await cancelOffer(page, c.sites, token, s, false);
    else if (accept) await acceptOffer(page, c.sites, token, price, s, false);
    else if (settings) {
      await page.goto(c.sites + "/shop/settings");
      const row = page.getByTestId("authorization").filter({ has: page.locator('a[href*="' + MARKETPLACE + '" i]') }).filter({ hasText: /MANA/ });
      await row.getByRole("button", { name: /^Turn off / }).click({ timeout: PAGE_MS });
    } else await pressImport(page);
  };
  const untouched = (switches = 0) => {
    const count = low ? 0 : 1;
    const requests = a.wallet.wanted.length - relay.before;
    if (requests !== count || relay.posts !== count || relay.finished !== count || relay.signed.length !== count || relay.switches !== switches ||
        a.wallet.chainId() !== SEPOLIA.chain.id || a.wallet.submissions || a.wallet.bound.length || a.cut.length)
      throw new Error(`Expected ${count} relay attempts and no wallet payment. Got ${requests} wallet requests, ${relay.posts} attempts and ${relay.switches} switches. ${a.cut.join(", ")}`);
  };
  const choice = () => a.page.getByTestId(target);
  const action = buy ? "buys the old order" : remove ? "removes the listing" : cancel ? "cancels the offer" :
    accept ? "accepts the offer" : transfer ? "transfers the wearable to B" : settings ? "turns the permission off" :
      "brings the listing into the Shop, removing its old MANA listing first";
  const reason = answer === "high" ? "high fees" : answer === "minimum" ? "a price below the minimum at the relay" :
    answer === "cap" ? "gas above the relay limit" : answer === "limited" ? "too many requests" : "the service being down";
  steps.push({
    name: `A ${action}. ${low ? "Below 1 MANA no relay request or signature is expected" : "Simulate " + reason + " with nothing sent"}`,
    part: "when", actor: "A", asks: low ? [] : [check(false)],
    async run(s) {
      await submit(s);
      if (low) await choice().waitFor({ timeout: PAGE_MS });
      else await s.wait("the simulated refusal", async () => relay.finished === 1 ? true : undefined, PAGE_MS);
      untouched();
    },
  });
  if (failure) {
    steps.push({
      name: id === "20i" ? "A simulated network rejection rules out payment" :
        id === "18j" ? "The simulated gas limit refusal offers no payment" : "The simulated rate limit offers Cancel and Try again without an automatic retry",
      part: "then", actor: "A", async run() {
        const panel = a.page.getByRole("dialog");
        const message = id === "20i" ? /can.t be completed right now/i : id === "18j" ? /offer can.t go through now/i : /Too many fee-free requests\. Try again later\./;
        await panel.filter({ hasText: message }).waitFor({ timeout: PAGE_MS });
        if (id === "20j") for (const name of ["Cancel", "Try again"]) {
          if (!await panel.getByRole("button", { name, exact: true }).isVisible()) throw new Error("Missing " + name + " after the rate limit");
        }
        if (id === "20i" && !fee.estimates) throw new Error("The transaction was never estimated");
        await a.page.waitForTimeout(1000);
        if (await pay(panel).count()) throw new Error("The Shop offers payment after a refusal");
        untouched();
      },
    });
    return steps;
  }
  steps.push({
    name: (id === "18i" ? "The simulated estimate is unavailable. A can still choose to pay" :
      ["11n", "18h", "21i"].includes(id) ? "With a simulated 0 POL only Close is offered, with the fee, balance and Learn more" :
      "The choice shows the simulated 0.002 POL fee, 2 POL balance and Learn more") +
      (id === "18h" ? ". After the simulated balance rises, the choice returns without a reload" :
        id === "11l" ? ". Cancel sends nothing. A opens the same order again" :
          !paying ? ". A dismisses the choice without a send" : "") +
      ". The sheet's dollar line is only on Polygon mainnet and isn't covered here. Amoy must show no dollar amount",
    part: "then", actor: "A", async run(s) {
      const close = await readChoice(choice(), id, fee.short);
      if (!fee.estimates || !fee.balances) throw new Error("The Shop didn't read this call's fee and A's POL balance");
      untouched();
      await s.shot("The choice before any network switch");
      if (id === "18h") {
        fee.short = false;
        relay.payAllowed = true;
        await pay(choice()).waitFor({ timeout: 24_000 });
        await readChoice(choice(), id, false);
        s.note("The simulated balance rose to 2 POL. The choice returned without reloading");
      }
      if (!paying || id === "11l") {
        await (id === "18h" ? choice().getByRole("button", { name: "Try again later" }) : close).click();
        await choice().waitFor({ state: "hidden", timeout: PAGE_MS });
        await a.page.waitForTimeout(750);
        untouched();
        if (id === "11l") {
          await submit(s);
          await readChoice(choice(), id, false);
          untouched();
        }
      }
    },
  });
  if (switchFails) steps.push({
    name: `A chooses to pay. Simulate a wallet that ${id === "17e" ? "declines" : "cannot make"} the switch. The page explains and permits a retry`,
    part: "then", actor: "A", async run() {
      const original = a.wallet.beforeSwitch!;
      a.wallet.beforeSwitch = chain => {
        original(chain);
        throw new WalletRefusal("Simulated network switch failure", id === "17e" ? 4001 : 4200);
      };
      relay.switchAllowed = true;
      try {
        await pay(choice()).click();
        const text = id === "17e"
          ? "Your wallet didn't switch to Polygon Amoy, so nothing was sent. Switch to Polygon Amoy to pay the fee yourself."
          : "We couldn't switch your wallet to Polygon Amoy, so nothing was sent. Choose Polygon Amoy in your wallet, then try again.";
        await a.page.getByTestId(target + "-network").filter({ hasText: text }).waitFor({ timeout: PAGE_MS });
        if (!await pay(choice()).isEnabled()) throw new Error("A cannot retry the switch");
        untouched(1);
      } finally {
        relay.switchAllowed = false;
        a.wallet.beforeSwitch = original;
      }
    },
  });
  if (paying) steps.push({
    name: "Only after A chooses Pay the fee yourself does the wallet switch to Amoy. Hold the matching request without sending",
    part: "then", actor: "A", stops: asked => {
      if (a.wallet.wanted.length - relay.before !== (low ? 1 : 2) || relay.posts !== (low ? 0 : 1) ||
          !relay.switchAllowed || relay.switches !== (switchFails ? 2 : 1) || a.wallet.chainId() !== AMOY.chain.id || a.wallet.submissions)
        throw new Error("The wallet was asked before the expected switch to Amoy");
      return check(true)(asked);
    },
    async run(s) {
      untouched(switchFails ? 1 : 0);
      const quoted = call()!;
      a.wallet.beforeDirect = (to, data) => {
        if (!same(to, quoted.to) || !same(data, quoted.call)) {
          a.cut.push("The wallet was asked for a different transaction from the one quoted");
          throw new Error("Different payment");
        }
      };
      const requests = a.wallet.wanted.length;
      relay.switchAllowed = true;
      await pay(choice()).click();
      await s.wait("the wallet to receive the same transaction", async () => a.wallet.wanted.length > requests ? true : undefined, PAGE_MS);
    },
  });
  return steps;
}

export const CHOICES: Scenario[] = choiceIds.map(id => ({
  id: "UC-" + id, uc: "UC-" + id, title: titles[id], polygonFirst: true, unfilmed: true,
  roles: { a: "uses the Shop from Sepolia", b: "the other account" },
  ...(id === "23d" ? { creator: true, pending: asCreator(ON_SALE!).pending } : {}),
  ...(local(id) ? { localOnly: true } : {}),
  steps: c => stepsFor(c, id),
}));
