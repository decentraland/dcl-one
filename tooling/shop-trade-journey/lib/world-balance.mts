import type { Frame } from "playwright-core";
import { lobby } from "./cases-world.mts";
import { CREDIT, cents, centsOf, type Cents } from "./credits.mts";
import { Waiting } from "./evidence.mts";
import { PAGE_MS, type Scenario, type Step } from "./scenarios.mts";
import { shopApi, type Item } from "./shop.mts";
import { seesCredits } from "./stage.mts";
import { checkWorldQuote, finishedQuote, openQuote, worldDialog } from "./world-choice.mts";
import { checkPurchase, proveBlock, sameCredits, worldGuard } from "./world-guard.mts";
import { catalogueOf, openSection, reachWallet, reviewCredits, selectItem } from "./world-purchase.mts";

const wait = { timeout: PAGE_MS };
export function missingCredits(words: string, cost: number, available: number) {
  const count = cost - available;
  const stated = words.match(/You will need to buy ([\d,]+) Credits to purchase this item\./i);
  if (!(count > 0) || !stated || Number(stated[1]!.replaceAll(",", "")) !== count)
    throw new Error("The Shop didn't say that " + count + " Credits were missing. " + words);
  return count;
}

export function declineText(words: string) {
  if (!/cancel|reject|declin/i.test(words)) throw new Error("The Shop didn't explain the refusal. " + words);
}

export async function searchBackpack(hud: Frame, name: string, kind: "Wearables" | "Emotes", alreadyOpen = false) {
  const pack = hud.getByRole("dialog", { name: /^Backpack$/i });
  const button = pack.getByRole("button", { name: kind, exact: true });
  if (!alreadyOpen) await button.click(wait);
  await button.and(hud.locator('[aria-current="true"]')).waitFor(wait);
  await pack.getByPlaceholder("Search", { exact: true }).fill(name, wait);
  if (kind === "Wearables")
    await pack.locator('[aria-label="Catalog"][aria-busy="false"]').waitFor(wait);
  return pack;
}

export async function copies(sites: string, owner: string, item: Item) {
  const params = new URLSearchParams({ owner: owner.toLowerCase(), contractAddress: item.contract, itemId: item.itemId, first: "1" });
  const result = await shopApi<{ total: number }>(sites, "nfts?" + params);
  if (!result || !Number.isSafeInteger(result.total) || result.total < 0) throw new Error("The node didn't report the number of copies A owns");
  return result.total;
}

export function comparePack(before: string[], after: string[]) {
  if (JSON.stringify([...before].sort()) !== JSON.stringify([...after].sort()))
    throw new Error("The Backpack search shows different items or quantities after the two declines");
}

async function backpackResults(hud: Frame, name: string) {
  await hud.getByRole("dialog", { name: /^Shop$/i }).getByRole("button", { name: /^Close$/i }).click(wait);
  await hud.getByRole("button", { name: /^Customize$/i }).click(wait);
  const pack = await searchBackpack(hud, name, "Wearables");
  const tiles = pack.locator('button[data-rarity][aria-pressed][aria-label]:visible');
  await tiles.first().or(pack.getByText("No results", { exact: true })).first().waitFor(wait);
  return tiles.evaluateAll(cards => cards.map(c => c.getAttribute("aria-label") + " " + (c.textContent?.match(/x[0-9]+/)?.[0] ?? "x1")));
}

function balanceCase(decline: boolean): Scenario {
  const id = decline ? "IW-07" : "IW-06";
  return {
    id, uc: id, title: decline ? "Decline a purchase with Credits in the world and try again" : "Open the Credits packs in the world when the balance is short",
    inWorld: true, unfilmed: true, roles: { a: "opens a wearable in the Shop" },
    steps({ a, sites }) {
      let hud!: Frame, guard!: Awaited<ReturnType<typeof worldGuard>>, chosen!: Awaited<ReturnType<typeof selectItem>>;
      let previous: string[] = [];
      let before: Cents | undefined, available = 0, requests = 0, reviewed = 0;
      const view = () => worldDialog(a);
      const balance = () => centsOf(a.key, a.address, sites);
      const first: Step = {
        name: decline ? "A checks the Backpack for a wearable within budget that the node says A does not own" :
          "A opens a wearable above the balance. If none is available, only A's page sees zero Credits",
        part: "given", actor: "A", async run(s) {
          before = await balance();
          available = Math.floor(before.free / CREDIT);
          requests = a.wallet.wanted.length;
          guard = await worldGuard(a, sites);
          const rows = catalogueOf(a, sites);
          hud = await lobby(a, sites, s);
          await proveBlock(a.page.mainFrame());
          await proveBlock(hud);
          await openSection(hud, "wearable");
          if (decline) {
            let owned = 0;
            try {
              chosen = await selectItem(hud, sites, rows, "wearable", n => cents(n) <= before!.free, async card => {
                if (await copies(sites, a.address, card) === 0) return true;
                owned++;
                return false;
              });
            } catch (e) {
              if (e instanceof Waiting && owned) throw new Waiting("A already owns every eligible wearable on this page");
              throw e;
            }
            const original = chosen.card;
            previous = await backpackResults(hud, original.name);
            s.note("Matching Backpack cards before Buy: " + previous.length);
            await s.shot("Backpack search before Buy");
            await hud.getByRole("dialog", { name: /^Backpack$/i }).getByRole("button", { name: /^Close$/i }).click(wait);
            await openSection(hud, "wearable");
            chosen = await selectItem(hud, sites, rows, "wearable", n => n === original.credits, card =>
              card.contract === original.contract && card.itemId === original.itemId && card.trade?.id === original.trade?.id && card.name === original.name);
          } else {
            const dollars = (card: typeof chosen.card) => card.trade?.currency === "dollars";
            try {
              chosen = await selectItem(hud, sites, rows, "wearable", n => n > available, dollars);
            } catch (e) {
              if (!(e instanceof Waiting)) throw e;
              chosen = await selectItem(hud, sites, rows, "wearable", n => n > 0, dollars);
              await seesCredits(a, 0);
              available = 0;
              s.note("Only A's page sees zero Credits. The server balance hasn't been changed.");
            }
          }
          return chosen.card.name + " for " + chosen.price + ". A has " + available + " Credits on screen";
        },
      };
      const last: Step = {
        name: "The server shows the same Credits and holds. Nothing was signed or sent", part: "after", actor: "A", always: true,
        async run() {
          if (!before) return;
          sameCredits(before, await balance());
          if (a.wallet.bound.length || a.wallet.submissions || a.relayed.length || a.wallet.wanted.length !== requests + reviewed)
            throw new Error("Unexpected wallet or relay activity during the purchase");
          if (guard && guard.reservations !== guard.releases) throw new Error("The page did not release its simulated Credits");
          return before.free / CREDIT + " Credits free, " + before.held / CREDIT + " held";
        },
      };
      if (!decline) return [first, {
        name: "Buy item shows Insufficient Funds, the item, and the number of Credits missing", part: "when", actor: "A", async run() {
          const title = await openQuote(a, sites, chosen.panel, chosen.card);
          if (title !== "Insufficient Funds") throw new Error("The Shop showed “" + title + "”");
          await view().getByTitle(chosen.price, { exact: true }).first().waitFor(wait);
          return missingCredits(await view().innerText(), chosen.card.credits, available) + " Credits missing";
        },
      }, {
        name: "Buy credits opens the Credits packs in the world", part: "then", actor: "A", async run() {
          await view().getByRole("button", { name: /^Buy credits$/i }).click(wait);
          await view().getByRole("heading", { name: "Choose your Credits Pack" }).waitFor(wait);
          await view().getByRole("button", { name: /^Buy [\d,]+ Credits for /i }).first().waitFor(wait);
        },
      }, {
        name: "A closes the packs without buying one. The wearable is still there to buy", part: "then", actor: "A", async run() {
          await view().getByRole("button", { name: /^Close$/i }).click(wait);
          await view().waitFor({ ...wait, state: "hidden" });
          await chosen.panel.getByRole("button", { name: /^Buy item$/i }).waitFor(wait);
        },
      }, last];
      const refusal = (attempt: number): Step => ({
        name: (attempt === 1 ? "A presses Buy item and declines in the wallet" : "A confirms the same purchase and declines again") +
          ". Only A's page sees its Credits reserved and released",
        actor: "A", part: "when", asks: [asked => checkPurchase(asked, a.address, chosen.card)],
        async run(s) {
          a.wallet.refuses = true;
          reviewed++;
          try { await reachWallet(a, guard, chosen.card); }
          finally { delete a.wallet.refuses; }
          await view().getByRole("heading", { name: "Oops! Something went wrong", exact: true }).waitFor(wait);
          const words = await view().getByRole("alert").innerText(wait);
          declineText(words);
          await view().getByRole("button", { name: /^Try again$/i }).waitFor(wait);
          await s.wait("the simulated release", async () => guard.releases === attempt || undefined, PAGE_MS);
          if (guard.reservations !== attempt) throw new Error("The number of reservations differs from the number of reviews");
          return words;
        },
      });
      return [first, {
        name: "A checks the price and chooses Credits if both methods are offered", part: "when", actor: "A", async run() {
          const title = await openQuote(a, sites, chosen.panel, chosen.card);
          return reviewCredits(a, title, chosen.card, chosen.price);
        },
      }, refusal(1), {
        name: "Try again opens a new review for the same wearable and price. A chooses Credits again", part: "then", actor: "A", async run() {
          const [request] = await Promise.all([
            a.page.waitForRequest(r => r.method() === "POST" && r.url() === sites + "/shop-api/v1/purchase-offers", wait),
            view().getByRole("button", { name: /^Try again$/i }).click(wait),
          ]);
          checkWorldQuote(request.postDataJSON(), chosen.card);
          await view().getByTitle(chosen.card.name, { exact: true }).waitFor(wait);
          const title = await finishedQuote(await request.response(), view());
          return reviewCredits(a, title, chosen.card, chosen.price);
        },
      }, refusal(2), {
        name: "A cancels. The same Backpack search is unchanged and the node still shows no copy", part: "then", actor: "A", async run() {
          await view().getByRole("button", { name: /^Cancel$/i }).click(wait);
          await view().waitFor({ ...wait, state: "hidden" });
          const after = await backpackResults(hud, chosen.card.name);
          comparePack(previous, after);
          if (await copies(sites, a.address, chosen.card)) throw new Error("A owns the wearable after declining both requests");
          return "Matching cards before and after: " + previous.length + " and " + after.length;
        },
      }, last];
    },
  };
}

export const WORLD_BALANCE = [balanceCase(false), balanceCase(true)];
