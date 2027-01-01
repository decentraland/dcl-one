import type { Frame, Locator } from "playwright-core";
import { erc20Abi, formatEther, maxUint256, parseEther, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { sentFromNow } from "./actor.mts";
import { mintsIn, succeeded } from "./chain.mts";
import { centsOf, CREDIT, endOf, heldOrSpent, purchasesOf, released, settledOrBack, type Cents } from "./credits.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { CHAIN_MS, INDEXED_MS, PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { lobby } from "./cases-world.mts";
import { copies } from "./world-balance.mts";
import { boughtTile, listsLate, noList, readsSaid, equipsBought, UNLISTED_MS } from "./world-bought.mts";
import { alreadyWorn, avatars, inWheel, isWorn, originalLook, search, urnOf, wheelOf, type Preview } from "./world-browse.mts";
import { choiceHeading, openQuote, paymentRow, pickOnly, worldDialog } from "./world-choice.mts";
import type { Card, Row } from "./world-guard.mts";
import { worldLimits, type WorldBuy } from "./world-limits.mts";
import { catalogueOf, openSection, reviewCredits, selectItem } from "./world-purchase.mts";
import { checkApproval, checkCredits, checkMana, eligible, mayBuy, venue } from "./world-settlement.mts";

const wait = { timeout: PAGE_MS };
const price = (id: WorldBuy) => worldLimits[id].cap + " " + worldLimits[id].currency;

/** The Backpack offers no Equip for what A has on, nor for an emote in the wheel. */
export function purchaseCandidate(id: WorldBuy, card: Card, look: Preview[], wheel: string[] = []) {
  return eligible(id, card) && !alreadyWorn(look, card) && !inWheel(wheel, card);
}

export function playing(reports: Preview[], card: Card) {
  return reports.some(r => r.kind === "preview" && [r.emote, r.upperBodyEmote].some(e => e?.urn.toLowerCase() === urnOf(card)));
}

export function checkedReceipt(receipts: TransactionReceipt[], card: Card, buyer: Hex, approval: boolean) {
  if (receipts.length !== (approval ? 2 : 1)) throw new Error("Unexpected number of successful transactions");
  const minted = mintsIn(receipts, card.contract, buyer);
  if (minted.length !== 1 || minted[0]!.itemId !== card.itemId || minted[0]!.hash !== receipts.at(-1)!.transactionHash)
    throw new Error("Expected one new copy of the selected item in the purchase receipt");
  if (approval) {
    const logs = receipts[0]!.logs.filter(l => l.address.toLowerCase() === AMOY.mana);
    const events = parseEventLogs({ abi: erc20Abi, eventName: "Approval", logs });
    const first = events[0]?.args;
    if (events.length !== 1 || first?.owner.toLowerCase() !== buyer.toLowerCase() ||
        first.spender.toLowerCase() !== venue(card) || first.value !== maxUint256)
      throw new Error("The approval receipt does not grant this venue the expected MANA amount");
  }
  return minted;
}

export async function oneMoreCopy(s: Pick<StepTools, "wait" | "note">, before: number, read: () => Promise<number>) {
  const expected = before + 1;
  let last: number | undefined;
  await s.wait("A's copies to go from " + before + " to " + expected, async () => {
    const after = await read();
    if (after !== last) s.note("A had " + before + " before Buy. The Shop now reports " + after + ".");
    last = after;
    if (after === before) return;
    if (after !== expected) throw new Error("Expected one more copy. A had " + before + " before Buy and now has " + after);
    return true;
  }, INDEXED_MS);
  return "A had " + before + " before Buy and now owns " + expected + ".";
}

/** A search defaults to all items. Explicitly choosing On sale keeps the Shop on the listing feed. */
export async function searchSales(hud: Frame, sites: string, name: string, first: boolean) {
  const shop = hud.getByRole("dialog", { name: /^Shop$/i });
  if (first) {
    const filters = shop.getByRole("button", { name: "Filters", exact: true });
    await filters.click(wait);
    const status = shop.getByRole("radiogroup", { name: "Status" });
    await status.getByRole("radio", { name: "On sale", exact: true }).click(wait);
    await status.getByRole("radio", { name: "On sale", exact: true, checked: true }).waitFor(wait);
    await filters.click(wait);
  }
  const [response] = await Promise.all([
    hud.page().waitForResponse(r => {
      const url = new URL(r.url());
      const q = url.searchParams;
      return url.origin === sites && url.pathname === "/shop-api/v3/catalog/unified" &&
        q.get("search")?.toLowerCase() === name.toLowerCase() && q.get("category") === "wearable" &&
        q.get("onSale") === "true" && q.get("groupBy") === "item" && Number(q.get("skip")) === 0;
    }, wait),
    search(hud, name),
  ]);
  if (!response.ok()) throw new Error("On-sale search for " + name + " returned HTTP " + response.status());
  const { data }: { data: Row[] } = await response.json();
  if (!Array.isArray(data)) throw new Error("No listing rows for " + name);
  await shop.locator('div[aria-busy="false"] > article[data-rarity]').first()
    .or(shop.getByText("No matches found", { exact: true })).first().waitFor(wait);
  return data;
}

export async function findPaidItem(id: WorldBuy, select: () => ReturnType<typeof selectItem>, search: (name: string) => Promise<void>) {
  try { return await select(); }
  catch (error) {
    if (!(error instanceof Waiting) || id !== "IW-02") throw error;
    for (const name of ["Hat", "Boxing Gloves", "Toga"]) {
      await search(name);
      try { return await select(); }
      catch (e) { if (!(e instanceof Waiting)) throw e; }
    }
    throw error;
  }
}

function stepsFor(id: WorldBuy, c: Context): Step[] {
  const { a, sites, gas, chain } = c;
  const local = c.worldLocal === true;
  const { kind, currency } = worldLimits[id];
  const mana = currency === "MANA";
  const wearable = kind === "wearable";
  const view = () => worldDialog(a);
  const balance = () => centsOf(a.key, a.address, sites);
  const funds = () => chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "balanceOf", args: [a.address] });
  const permission = (card: Card) => chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance", args: [a.address, venue(card)] });
  let card!: Card, panel!: Locator, label!: string, hud!: Frame, before!: Cents, coins!: bigint;
  const gate = a.worldGate!;
  let owned!: number;
  let approval = false, authorized = false, confirming = false;
  let changed = false, purchaseHash!: Hex;
  let unlisted: Awaited<ReturnType<typeof listsLate>> | undefined, listedFrom = Infinity;
  const guard = () => {
    if (changed || hud.isDetached()) throw new Error("The game or its page reloaded during the purchase");
    if (a.cut.length) throw new Error(a.cut.join(", "));
  };
  const start: Step[] = [{
    name: "A finds " + (wearable ? "a wearable A is not wearing" : "an emote that is not in A's wheel") + " for at most " + price(id) + ", preferring one A does not own. No top-up", actor: "A", part: "given",
    async run(s) {
      if (gas === a.wallet.holds || chain.chain.id !== AMOY.chain.id) throw new Error("Unexpected wallet or network");
      if (gas && !gate) throw new Error("Missing payment guard");
      const rows = catalogueOf(a, sites);
      [coins, before] = await Promise.all([funds(), balance()]);
      if (before.held) throw new Waiting("A already has Credits on hold");
      hud = await lobby(a, sites, s);
      a.page.on("framenavigated", frame => { if (frame === hud || frame === a.page.mainFrame()) changed = true; });
      await openSection(hud, kind);
      const look = wearable ? await originalLook(hud, s) : [];
      const wheel = wearable ? [] : await wheelOf(sites, a.address);
      let blocked: Waiting | undefined;
      try {
        let results: Row[] | undefined;
        const select = () => selectItem(hud, sites, async () => results ?? rows(), kind, () => true, async candidate => {
          if (!purchaseCandidate(id, candidate, look, wheel)) return false;
          try {
            mayBuy(id, candidate, coins, mana ? await permission(candidate) : 0n, before.free, local);
          } catch (e) {
            if (!(e instanceof Waiting)) throw e;
            blocked = e;
            return false;
          }
          return await copies(sites, a.address, candidate) === 0 ? true : "fallback";
        });
        const chosen = await findPaidItem(id, select, async name => {
          s.note("No eligible wearable on the loaded page. A searches On sale for " + name);
          results = await searchSales(hud, sites, name, results === undefined);
          s.note("The Shop returned " + results.length + " on-sale results for " + name + ", including " +
            results.filter(r => r.acquisition === "store").length + " from the Store");
        });
        ({ card, panel, price: label } = chosen);
        approval = mayBuy(id, card, coins, mana ? await permission(card) : 0n, before.free, local);
        s.note(card.trade ? "Selected a Marketplace V3 item" : "Selected a Store item");
      } catch (e) {
        if (e instanceof Waiting) throw blocked ?? new Waiting("No " + kind + " within " + price(id) + " on the checked Shop pages");
        throw e;
      }
      return card.name + ". A has " + formatEther(coins) + " MANA and " + before.free / CREDIT + " Credits";
    },
  }, {
    name: "A checks the quote and selects " + (mana ? "Polygon MANA" : "Credits") + " alone, capped at " + price(id),
    actor: "A", part: "when", async run() {
      guard();
      const title = await openQuote(a, sites, panel, card);
      if (!mana) return reviewCredits(a, title, card, label);
      choiceHeading(title);
      await paymentRow(view(), "Polygon MANA").locator(":scope > span:last-child").getByTitle(card.price + " MANA", { exact: true }).last().waitFor(wait);
      await pickOnly(view(), "Polygon MANA");
      return card.price + " MANA. " + (approval ? "Permission needed on the fork" : "Permission already sufficient");
    },
  }];
  if (!gas) return [...start, {
    name: "A presses Cancel before payment. No reservation, signature or relay request", actor: "A", part: "then", async run() {
      await view().getByRole("button", { name: /^Cancel$/i }).click(wait);
      await view().waitFor({ state: "hidden", ...wait });
      guard();
    },
  }];

  return [...start, {
    name: "A confirms once, up to " + price(id) + (mana ? ". Authorize only if needed on the disposable fork" : ". The node reserves the Credits"),
    actor: "A", part: "when",
    asks: [{ maybe: asked => {
      guard();
      return checkApproval(asked, a.address, mana && local && approval && authorized, venue(card));
    } }, asked => {
      guard();
      if (!confirming || (approval && (!authorized || !gate.approved()))) throw new Error("Confirmation or the required permission was skipped");
      return mana ? checkMana(asked, a.address, card, id) : checkCredits(asked, a.address, card, id, gate.hold());
    }],
    async run(s) {
      guard();
      const sent = sentFromNow(a);
      const first = a.relayed.length;
      approval = mayBuy(id, card, await funds(), mana ? await permission(card) : 0n, (await balance()).free, local);
      owned = await copies(sites, a.address, card);
      s.note("Before Buy, A owns " + owned + " copies of " + card.name);
      if (local && !owned) unlisted = await listsLate(a.context, a.address, card, () => listedFrom);
      guard();
      gate.start(id, card, approval);
      if (!mana) gate.verifyHold(async () => {
        s.note(gate.expiry()!);
        s.note(heldOrSpent(before, await balance(), card.credits, false));
      });
      confirming = true;
      await view().getByRole("button", { name: /^Buy item$/i }).click(wait);
      const success = view().getByRole("heading", { name: "Purchase successful!", exact: true });
      const grant = view().getByRole("heading", { name: "Authorize MANA", exact: true });
      const error = view().getByRole("heading", { name: /Oops|Insufficient Funds|Something went wrong/i });
      await s.wait("the result of Buy", async () => {
        guard();
        if (await error.isVisible()) throw new Error(await view().innerText());
        if (!authorized && await grant.isVisible()) {
          if (!local || !approval) throw new Error("Unexpected Authorize MANA. " + await view().innerText());
          await s.shot("The permission on the fork");
          authorized = true;
          await view().getByRole("button", { name: /^Authorize$/i }).click(wait);
        }
        return await success.isVisible() || undefined;
      }, INDEXED_MS);
      if (!gate.complete() || a.relayed.length - first !== (approval ? 2 : 1) || sent().length !== (approval ? 2 : 1))
        throw new Error("Expected one relayed purchase and only its required approval");
      const receipts = await s.wait("the purchase receipt", async () => {
        const found = await succeeded(chain, sent());
        return found.length === sent().length ? found : undefined;
      }, CHAIN_MS);
      purchaseHash = checkedReceipt(receipts, card, a.address, approval)[0]!.hash;
      if (approval) {
        s.permission();
        s.note("MANA approval on the fork for " + (card.trade ? "Marketplace V3" : "Collection Store") + ", unlimited (" + maxUint256 + " base units)");
      }
      if (coins - await funds() !== (mana ? parseEther(card.price) : 0n)) throw new Error("A's MANA changed by a different amount");
      return "Purchase successful! One copy minted for A. " + (mana ? card.price + " MANA" : card.credits + " Credits");
    },
  }, {
    name: "Go to backpack shows the purchase at once, marked NEW. A presses Equip once, and the item is equipped when the server lists it. No reload" +
      (local ? ". The test keeps it off the server's list for " + UNLISTED_MS / 1000 + " seconds" : ""),
    actor: "A", part: "then", async run(s) {
      guard();
      const tile = boughtTile(hud, card.name);
      // The click can already start a read before it resolves, so the report counts from just before it.
      let pressed: number | undefined;
      const said = await equipsBought(s, tile, async () => {
        const from = Date.now();
        await view().getByRole("button", { name: /^Go to backpack$/i }).click(wait);
        pressed = from;
        listedFrom = Date.now() + UNLISTED_MS;
      }, { ...(unlisted ? { unlisted: () => Date.now() < listedFrom } : {}), kept: wearable, guard, unjudged: () => noList(unlisted) }).finally(() => { if (unlisted && pressed !== undefined) s.note(readsSaid(unlisted.reads, pressed)); });
      const unjudged = noList(unlisted);
      if (unjudged) throw new Error(unjudged);
      return said;
    },
  }, ...(wearable ? [] : [{
    name: "A picks it in the Backpack",
    actor: "A", part: "when" as const, async run() {
      await boughtTile(hud, card.name).first().click(wait);
      guard();
    },
  }]), {
    name: "A " + (wearable ? "wears the wearable" : "plays the emote") + " in the preview. Ownership and the single charge agree",
    actor: "A", part: "then", async run(s) {
      await s.wait("the engine to show the purchased item", async () => {
        guard();
        const reports = await avatars(hud);
        return (wearable ? isWorn(reports, card) : playing(reports, card)) || undefined;
      }, PAGE_MS);
      await s.shot("The purchased item in the preview");
      const count = await oneMoreCopy(s, owned, () => copies(sites, a.address, card));
      guard();
      if (mana) {
        const now = await balance();
        if (before.free !== now.free || before.held !== now.held) throw new Error("A's Credits changed during the MANA purchase");
        return count + " Credits unchanged";
      }
      const hold = gate.hold()!;
      const lines = await s.wait("settlement of this Credits hold", async () => endOf(await purchasesOf(a.key, a.address, sites), hold.salt), INDEXED_MS);
      const after = await balance();
      if (!released(before, after, card.credits, true)) throw new Error("The node did not settle the displayed Credits amount once");
      return count + " " + settledOrBack(lines, card, [{ hash: purchaseHash }], { had: before.free / CREDIT, left: after.free / CREDIT, price: card.credits });
    },
  }];
}

function purchase(id: WorldBuy): Scenario {
  const { kind, currency } = worldLimits[id];
  return { id, uc: id, title: "Buy and " + (kind === "wearable" ? "wear a wearable" : "play an emote") + " with " + currency + " in the world",
    inWorld: true, unfilmed: true, roles: { a: "buys one item" }, sends: "alone", needs: () => ({}), steps: c => stepsFor(id, c) };
}

export const WORLD_PAID = (Object.keys(worldLimits) as WorldBuy[]).map(purchase);
