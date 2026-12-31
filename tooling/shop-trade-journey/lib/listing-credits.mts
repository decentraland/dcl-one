import { erc20Abi } from "viem";
import { guarded } from "./browser.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { cents, centsOf, CREDIT, type Cents } from "./credits.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { PAGE_MS, type Context } from "./scenarios.mts";
import { buyButton, itemUrl, payButton, priceIn, text } from "./shop.mts";

export const holdPath = (path: string) => /^\/(?:shop-api\/v1\/credit-authorizations|credits\/credits\/authorize)(?:\/batch)?$/.test(path);

export function checkLedger(before: Cents, after: Cents, requests: number) {
  if (requests || after.held || before.free !== after.free || before.held !== after.held)
    throw new Error(`The Shop requested a Credits hold ${requests} time(s). B had ${before.free / CREDIT} free and ${before.held / CREDIT} held, then ${after.free / CREDIT} free and ${after.held / CREDIT} held`);
}

export function checkParts(split: boolean, free: number, credits: number, mana: number) {
  if (!(credits > 0) || (split ? cents(credits) !== free || !(mana > 0 && mana < 1) : cents(credits) > free || mana !== 0))
    throw new Error(`With ${free / CREDIT} Credits available, B was asked for ${credits} Credits and ${mana} MANA`);
}

export async function creditReview(c: Context, split: boolean) {
  const { b, sites, chain, localPurchase } = c;
  const { page, wallet } = b;
  if (!localPurchase || !c.gas || localPurchase.run.id !== (split ? "UC-12z" : "UC-12y") ||
      sites !== localPurchase.run.origin || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(sites) ||
      !wallet.holds || wallet.localPurchase || wallet.standIn) throw new Error("An isolated local Credits review is required");
  const ledger = () => centsOf(b.key, b.address, sites);
  const permission = () => chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance",
    args: [b.address, AMOY_CREDITS_MANAGER] });
  const before = await ledger();
  if (before.held || (split ? before.free !== CREDIT : before.free < 3 * CREDIT) || await permission() !== 0n)
    throw new Waiting("B needs " + (split ? "one free Credit" : "enough Credits") + ", no holds and no MANA permission for the Credits manager");
  const start = wallet.wanted.length;
  let requests = 0;
  let response: Promise<unknown> | undefined;
  // Only the local node may receive this request. A hold counts even if the Shop immediately releases it.
  await page.route(url => holdPath(url.pathname), guarded(async route => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    requests++;
    const url = new URL(req.url());
    if (requests !== 1 || url.origin !== sites || url.search || req.frame() !== page.mainFrame() ||
        new URL(page.url()).origin !== sites || !wallet.holds || !url.pathname.endsWith("/batch")) return route.abort();
    const body = req.postDataJSON();
    if (body?.items?.length !== 1 || body.items[0]?.tradeId !== localPurchase.seed.tradeId ||
        body.items[0]?.contractAddress?.toLowerCase() !== c.item.contract.toLowerCase() || body.items[0]?.itemId !== "0")
      return route.abort();
    response = route.fetch({ timeout: 10_000, maxRedirects: 0, maxRetries: 0 }).then(async reply => {
      if (reply.status() >= 300 && reply.status() < 400) return route.abort();
      await route.fulfill({ response: reply });
    }).catch(() => route.abort().catch(() => {}));
    await response;
  }));
  const credits = page.getByTestId("pay-with-credits");
  const mana = page.getByTestId("pay-with-mana");
  async function parts() {
    if (!await credits.isChecked() || await mana.isChecked() !== split) throw new Error("The payment method changed before confirmation");
    const count = priceIn(await text(page, "pay-with-credits-amount"));
    const amount = split ? priceIn(await text(page, "pay-with-mana-amount")) : 0;
    checkParts(split, before.free, count, amount);
    return count + " Credits and " + amount + " MANA";
  }
  return {
    async open(s: StepTools) {
      await page.goto(itemUrl(sites, c.item));
      await buyButton(page).click({ timeout: PAGE_MS });
      await mana.waitFor({ timeout: PAGE_MS });
      await credits.waitFor({ timeout: PAGE_MS });
      if (!await credits.isChecked()) await credits.click();
      if (await mana.isChecked() !== split) await mana.click();
      await payButton(page).waitFor({ timeout: PAGE_MS });
      s.note("B selected " + await parts() + ". The node reports " + before.free / CREDIT + " Credits free, none held.");
    },
    async ready() {
      if (requests || wallet.wanted.length !== start) throw new Error("The Shop requested a reservation or the wallet before Buy");
      await parts();
    },
    async finish(s: StepTools) {
      await response;
      const after = await ledger();
      s.note(`Credits authorization requests: ${requests}. B's free Credits: ${before.free / CREDIT} → ${after.free / CREDIT}. Held: ${before.held / CREDIT} → ${after.held / CREDIT}.`);
      checkLedger(before, after, requests);
      if (wallet.wanted.length !== start || await permission() !== 0n) throw new Error("B's wallet was asked or its MANA permission changed");
    },
  };
}
