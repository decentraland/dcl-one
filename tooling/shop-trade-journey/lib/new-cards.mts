import type { Page } from "playwright-core";
import { erc20Abi, parseEther } from "viem";
import { sentFromNow } from "./actor.mts";
import { manaSpentAt, mintsIn, succeeded, type Minted } from "./chain.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { CHAIN_MS, eachOf, INDEXED_MS, PAGE_MS, type Scenario, type Step } from "./scenarios.mts";
import { buyItem, catalogue, fillCart, itemOf, payCart, priceIn, tokenRecord, tokensOf, tokenUrl, type Item } from "./shop.mts";
import { batchMana, storePurchase } from "./world-limits.mts";
import { checkStore } from "./world-settlement.mts";
import { buysNew, STORE } from "./stops.mts";

export const newCards = (id: string) => ["UC-01p", "UC-07o", "UC-01q"].includes(id);
export function releaseLine(id: string) {
  if (!newCards(id)) throw new Error("No held index for this case");
  return "E2E_RELEASE_AMOY " + id;
}

type Row = { path: string; bought: boolean };
export function shelfState(rows: Row[], paths: string[], pending: boolean | undefined) {
  if (!paths.length || new Set(paths).size !== paths.length) throw new Error("Expected distinct minted tokens");
  if (rows.some(row => row.bought && !paths.includes(row.path))) throw new Error("Just bought is on a different token");
  for (const path of paths) {
    if (rows.filter(row => row.path === path).length > 1) throw new Error("My items shows two cards for one minted token");
  }
  return paths.every(path => rows.some(row => row.path === path && (pending === undefined || row.bought === pending)));
}

export function watchShelf(paths: string[], note: (text: string) => void) {
  const active = new Map<string, number>();
  return (rows: Row[], elapsed: number, last = false) => {
    // A missing server card can recover during the minute. Duplicates and misplaced badges always throw.
    shelfState(rows, paths, false);
    const problems = new Set<string>();
    for (const [i, path] of paths.entries()) {
      const row = rows.find(r => r.path === path);
      if (!row || row.bought) problems.add("Card " + (i + 1) + (row ? " shows Just bought again" : " is missing"));
    }
    for (const problem of problems) {
      if (!active.has(problem)) active.set(problem, elapsed);
    }
    for (const [problem, start] of active) {
      if (!last && problems.has(problem)) continue;
      note(problem + " from " + start + " ms into the minute for " + (elapsed - start) + " ms" +
        (problems.has(problem) ? ", still unresolved" : ", recovered"));
      active.delete(problem);
    }
    if (last && problems.size) throw new Error("After a minute this is still true. " + [...problems].join(". "));
  };
}

async function cards(page: Page) {
  return page.getByTestId("shop-asset-tile").evaluateAll(tiles => tiles.filter(el => el.getClientRects().length).map(el => {
    const link = [el, ...el.querySelectorAll("a[href]")].find((node): node is HTMLAnchorElement =>
      node instanceof HTMLAnchorElement && node.origin === location.origin && node.pathname.startsWith("/shop/token/"));
    return { path: link?.pathname.toLowerCase() ?? "", bought: [...el.querySelectorAll('[data-testid="card-status"]')]
      .some(badge => !!badge.getClientRects().length && badge.textContent?.trim().toLowerCase() === "just bought") };
  }));
}

async function checkShelf(page: Page, paths: string[], pending: boolean, s: StepTools) {
  const what = paths.length + (pending ? " Just bought" : " server") + " card(s), one for each minted token";
  await s.wait(what, async () => shelfState(await cards(page), paths, pending) || undefined, pending ? PAGE_MS : INDEXED_MS);
  await s.shot(what);
  if (!shelfState(await cards(page), paths, pending)) throw new Error("My items changed while showing " + what);
  return what;
}

async function openItems(page: Page, cart: boolean) {
  const opts = { timeout: PAGE_MS };
  if (cart) await page.getByTestId("success-done").getByRole("button", { name: /^My items$/i }).click(opts);
  else {
    await page.getByRole("button", { name: /^Continue shopping$/i }).click(opts);
    const link = page.locator('a[href="/shop/my-items"]:visible').first();
    if (!await link.isVisible()) await page.locator('button[aria-label^="Account: "]:visible').first().click(opts);
    await link.click(opts);
  }
  await page.waitForURL(u => u.pathname === "/shop/my-items", opts);
}

export function storeSelection(available: string[], owned: string[], count: number) {
  const ids = [...new Set(available)].sort((a, b) => Number(owned.includes(a)) - Number(owned.includes(b)));
  if (ids.length < count) throw new Waiting("A needs " + count + " different Store wearables at 1 MANA in stock");
  return ids.slice(0, count);
}

export function deployedCards(cases: readonly Scenario[], names: string[]) {
  if (batchMana(names) === undefined) return cases;
  return cases.map(s => names.includes(s.id) && storePurchase(s.id) ? arrival(s.id, s.title, true) : s);
}

function arrival(id: string, title: string, deployed = false): Scenario {
  const cart = id === "UC-07o", twice = id === "UC-01q";
  const count = cart || twice ? 2 : 1;
  return {
    id, uc: id, title, roles: { a: "buys new wearables" }, unfilmed: true,
    ...(deployed ? { sends: "alone" as const } : {
      localOnly: true,
      pending: async () => "Name this case alone with --spend-gas on the disposable local Shop with the Amoy index held back",
    }),
    needs: () => ({}),
    steps(c) {
      const { a, sites, chain } = c;
      const items: Item[] = [], minted: Minted[] = [];
      const paths = () => minted.map(t => new URL(tokenUrl(sites, t)).pathname.toLowerCase());
      let receipt = 0;
      const observe = async (s: StepTools, server = false) => {
        const expected = paths();
        const ready = (rows: Row[]) => shelfState(rows, expected, server ? false : undefined);
        const description = "one " + (server ? "server " : "") + "card per minted token";
        const rows = await s.wait(description, async () => {
          const seen = await cards(a.page);
          return ready(seen) ? seen : undefined;
        }, server ? INDEXED_MS : PAGE_MS);
        const elapsed = Date.now() - receipt;
        const note = expected.map((path, i) => "#" + minted[i]!.tokenId + " " +
          (rows.find(row => row.path === path)!.bought ? "Just bought" : "server")).join(", ");
        await s.shot(description);
        if (!ready(await cards(a.page))) throw new Error("My items changed while showing " + description);
        return note + " at " + elapsed + " ms after the receipt was observed";
      };
      const indexed = async () => {
        if (deployed) {
          const owners = await Promise.all(minted.map(t => tokenRecord(sites, t)));
          return owners.filter(row => row?.owner === a.address.toLowerCase()).length;
        }
        const ids = new Set((await tokensOf(sites, c.item.contract, a.address)).map(t => t.tokenId));
        return minted.filter(t => ids.has(t.tokenId)).length;
      };
      const steps: Step[] = [{
        name: deployed ? "A has enough MANA and existing Store permission for " + count + " MANA" :
          "A has a fresh local snapshot, enough Store permission and none of these wearables. The Amoy index is held back",
        part: "given", actor: "A", async run(s) {
          if (!c.gas || c.price !== "1" || chain.chain.id !== AMOY.chain.id ||
              (deployed ? c.worldLocal !== false || !a.worldGate : new URL(sites).hostname !== "127.0.0.1"))
            throw new Waiting(deployed ? "A guarded Store purchase on Amoy is required" : "This purchase requires the local 1 MANA snapshot");
          const amount = BigInt(count) * parseEther("1");
          const token = { address: AMOY.mana, abi: erc20Abi } as const;
          const balance = await chain.readContract({ ...token, functionName: "balanceOf", args: [a.address] });
          const allowed = await chain.readContract({ ...token, functionName: "allowance", args: [a.address, STORE] });
          if (balance < amount || allowed < amount) throw new Waiting("A needs enough MANA and Store allowance for the full case");
          const contract = c.item.contract.toLowerCase();
          const rows = await catalogue(sites, "contractAddress=" + contract + "&isOnSale=true&first=100");
          const held = await tokensOf(sites, contract, a.address);
          if (deployed) {
            const available = rows.filter(r => r.contractAddress.toLowerCase() === contract && r.category === "wearable" &&
              !r.tradeId && r.priceCurrency === "MANA" && r.price === String(parseEther("1")) && r.available > 0)
              .map(r => String(r.itemId));
            for (const itemId of storeSelection(available, held.map(itemOf), count)) items.push({ contract, itemId });
          } else for (const itemId of cart ? ["0", "1"] : ["0"]) {
            const row = rows.find(r => r.contractAddress.toLowerCase() === contract && String(r.itemId) === itemId);
            if (!row || row.category !== "wearable" || row.tradeId || row.priceCurrency !== "MANA" || row.price !== String(parseEther("1")) ||
                row.available < (twice ? 2 : 1) || held.some(t => itemOf(t) === itemId))
              throw new Waiting("A needs an unowned Store wearable #" + itemId + " at 1 MANA with enough stock");
            items.push({ contract, itemId });
          }
          if (cart) await fillCart(a.page, sites, items, s);
        },
      }];
      for (let n = 1; n <= (twice ? 2 : 1); n++) {
        const total = cart ? 2 : 1;
        let reviewed = false;
        steps.push({
          name: cart ? "A pays 2 MANA for two different items in one cart" : n === 1 ? "A chooses Buy now and pays 1 MANA" : "A buys another copy of the same item for 1 MANA",
          part: "when", actor: "A",
          asks: [asked => {
            if (!deployed) return buysNew(a.address, items.map(item => ({ item, price: "1" })))(asked);
            if (!reviewed || items.length !== count || a.cut.length) throw new Error("No matching Store review");
            return checkStore(asked, a.address, items);
          }],
          async run(s) {
            const sent = sentFromNow(a);
            const price = (text: string) => {
              if (priceIn(text) !== total) throw new Error("The Shop showed “" + text + "”");
              if (deployed) a.worldGate!.startStore();
              reviewed = true;
            };
            let checking = false;
            const timer = deployed ? setInterval(async () => {
              if (checking || receipt || !sent().length) return;
              checking = true;
              try { if ((await succeeded(chain, sent())).length) receipt ||= Date.now(); }
              finally { checking = false; }
            }, 250) : undefined;
            try {
              if (cart) await payCart(a.page, "mana", s, price);
              else await buyItem(a.page, sites, items[0]!, "mana", s, price);
            } finally { clearInterval(timer); }
            const fresh = await s.wait("one purchase receipt", async () => {
              const mints = mintsIn(await succeeded(chain, sent()), c.item.contract, a.address);
              return mints.length ? mints : undefined;
            }, CHAIN_MS);
            receipt ||= Date.now();
            eachOf(fresh, items);
            if (deployed && (!a.worldGate!.complete() || a.wallet.sent.length || a.relay.length !== 1 ||
                a.relay[0]!.hash !== fresh[0]?.hash || a.cut.length))
              throw new Error("Expected one checked Store submission through the relay");
            if (sent().length !== 1 || s.permissions()) throw new Error("Expected one purchase and no new permission");
            const { spent } = await s.wait("A's MANA at the receipt block", () => manaSpentAt(chain, a.address, fresh[0]!.block), CHAIN_MS);
            if (spent !== BigInt(total) * parseEther("1")) throw new Error("A paid a different amount");
            minted.push(...fresh);
            return "Minted " + fresh.length + " at block " + fresh[0]!.block;
          },
        }, {
          name: deployed ? "My items shows one card per minted token, with or without Just bought" : "My items shows Just bought once on each of " + (cart ? 2 : n) + " new copies", part: "then", actor: "A",
          async run(s) {
            await openItems(a.page, cart);
            return deployed ? observe(s) : checkShelf(a.page, paths(), true, s);
          },
        }, {
          name: deployed ? "A reloads My items and sees one card per minted token" : "A reloads My items and the same " + (cart ? 2 : n) + " Just bought cards remain", part: "then", actor: "A",
          async run(s) {
            await a.page.reload({ waitUntil: "domcontentloaded" });
            if (deployed) return observe(s);
            const seen = await checkShelf(a.page, paths(), true, s);
            if (await indexed()) throw new Error("The Shop index already lists a minted token before release");
            return seen;
          },
        });
      }
      steps.push({
        name: "Once the index catches up, the server cards replace Just bought without duplicates", part: "then", actor: "A",
        async run(s) {
          if (!deployed) console.log(releaseLine(id));
          await s.wait("the node to list every minted token for A", async () => await indexed() === count || undefined, INDEXED_MS);
          return deployed ? observe(s, true) : checkShelf(a.page, paths(), false, s);
        },
      });
      if (deployed) steps.push({
        name: "One minute later each server card still appears once without a reload", part: "then", actor: "A",
        async run(s) {
          const sample = watchShelf(paths(), text => s.note(text));
          const start = Date.now();
          for (;;) {
            const rows = await cards(a.page);
            const elapsed = Date.now() - start;
            sample(rows, elapsed, elapsed >= 60_000);
            if (elapsed >= 60_000) break;
            await a.page.waitForTimeout(Math.min(1000, 60_000 - elapsed));
          }
          await s.shot("One server card for each mint after one minute");
          return count + " server card(s) at " + (Date.now() - receipt) + " ms after the receipt was observed";
        },
      }, {
        name: "A reloads again and still sees one server card per new token", part: "then", actor: "A",
        async run(s) {
          await a.page.reload({ waitUntil: "domcontentloaded" });
          return observe(s, true);
        },
      });
      return steps;
    },
  };
}

export const NEW_CARDS = [
  arrival("UC-01p", "Find a new wearable in My items after Buy now"),
  arrival("UC-01q", "Buy the same wearable twice and find both copies in My items"),
  arrival("UC-07o", "Find both new wearables in My items after paying for a cart"),
];
