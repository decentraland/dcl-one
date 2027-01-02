import type { Frame, Locator, Response } from "playwright-core";
import { erc20Abi, formatEther, parseEther } from "viem";
import { lobby, visibleItems } from "./cases-world.mts";
import { searchItem } from "./world-search.mts";
import { creditsOf } from "./credits.mts";
import { Waiting } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { PAGE_MS, type Person, type Scenario } from "./scenarios.mts";

export const dove = { name: "Dove", contract: "0x47965e35cd5988ead1e218b0821f9a31b2a8c65e", itemId: "0", mana: "1", credits: 3 };
export const jacket = { name: "jacket", contract: "0x75b31b169b2e38b9cc3ef5cdaba81a626a6d5173", itemId: "0", mana: "15" };
type Choice = typeof jacket & { credits?: number };
const wait = { timeout: PAGE_MS };

export function checkChoiceFunds(item: Choice, mana: bigint, credits: number) {
  if (item.credits != null) {
    if (mana < parseEther(item.mana) || credits < item.credits)
      throw new Waiting(`A needs at least ${item.mana} MANA on Amoy and ${item.credits} Credits`);
  } else if (mana >= parseEther(item.mana)) throw new Waiting(`A needs less than ${item.mana} MANA on Amoy`);
}

/** The Shop asked for the price of one copy of each of these, and of nothing else. */
export function checkCartQuote(body: unknown, items: readonly { contract: string; itemId: string }[]) {
  type Line = { quantity?: unknown; asset?: { chainId?: unknown; contract?: string; token?: { kind?: string; itemId?: string } } };
  const lines = (body as { lines?: Line[] } | null)?.lines;
  const key = (contract = "", itemId = "") => contract.toLowerCase() + "/" + itemId;
  const asked = Array.isArray(lines) ? lines.filter(l => l.quantity === 1 && l.asset?.chainId === AMOY.chain.id && l.asset.token?.kind === "item")
    .map(l => key(l.asset!.contract, l.asset!.token!.itemId)) : [];
  const expected = items.map(i => key(i.contract, i.itemId));
  if (asked.length !== lines?.length || JSON.stringify(asked.sort()) !== JSON.stringify(expected.sort()))
    throw new Error("The Shop didn't ask for the price of one copy of each selected Amoy item");
}

export const checkWorldQuote = (body: unknown, item: { contract: string; itemId: string }) => checkCartQuote(body, [item]);

export function choiceHeading(title: string) {
  if (/^Buy item$/i.test(title)) throw new Error("The Shop offered only Credits for an item priced in MANA");
  if (title !== "Choose your payment method") throw new Error("The Shop showed “" + title + "”");
}

export const worldDialog = (a: Person) => a.page.locator("dialog[data-shell-dialog]");
export const paymentRow = (view: Locator, name: "Credits" | "Polygon MANA") =>
  view.locator('label').filter({ has: view.page().getByText(name, { exact: true }) });

export async function pickOnly(view: Locator, name: "Credits" | "Polygon MANA") {
  const row = paymentRow(view, name);
  const other = paymentRow(view, name === "Credits" ? "Polygon MANA" : "Credits");
  const input = row.locator("input");
  if (!await input.isEnabled()) throw new Error(name + " is unavailable");
  if (!await input.isChecked()) await row.click(wait);
  if (await other.locator('input[type="checkbox"]:checked').count()) await other.click(wait);
  await row.locator("input:checked").waitFor({ ...wait, state: "attached" });
  if (await other.locator("input").isChecked()) throw new Error("Both methods stayed selected");
}

export async function finishedQuote(response: Response | null, view: Locator) {
  if (!response || await response.finished()) throw new Error("The purchase quote did not finish");
  // The loading dialog already has the item's name, Cancel and a disabled Buy button.
  await view.getByRole("button", { name: /^(Buy items?|Buy credits|Try again)$/i, disabled: false })
    .or(view.locator("label:has(input)")).first().waitFor(wait);
  return (await view.locator('xpath=.//*[@role="group" and @aria-label]//h2').first().textContent(wait) ?? "").trim();
}

// Check the item the shell actually priced, even when two cards share a name.
export async function openQuote(a: Person, sites: string, panel: Locator, item: { contract: string; itemId: string; name: string }) {
  const [request] = await Promise.all([
    a.page.waitForRequest(r => r.method() === "POST" && r.url() === sites + "/shop-api/v1/purchase-offers", wait),
    panel.getByRole("button", { name: /^Buy item$/i }).click(wait),
  ]);
  checkWorldQuote(request.postDataJSON(), item);
  const view = worldDialog(a);
  await view.getByTitle(item.name, { exact: true }).first().waitFor(wait);
  return finishedQuote(await request.response(), view);
}

export function afterSignIn(requests: readonly unknown[]) {
  const count = requests.length;
  return () => {
    if (requests.length !== count) throw new Error("The wallet was asked before confirmation");
  };
}

function choices(item: Choice): Scenario {
  const short = item.credits == null;
  const id = short ? "IW-20" : "IW-19";
  return {
    id, uc: id, title: short ? "See when there isn't enough Polygon MANA in the world" : "Choose how to pay for an item priced in MANA in the world",
    inWorld: true, unfilmed: true, roles: { a: "opens a purchase and cancels" },
    pending: async sites => ["127.0.0.1", "[::1]", "localhost"].includes(new URL(sites).hostname)
      ? item.name + " requires its collection and item on the deployed testnet Shop" : null,
    steps({ a, chain, sites }) {
      let hud!: Frame, panel!: Locator, chosen!: string, quiet!: () => void;
      const view = () => worldDialog(a);
      return [{
        name: short ? "A has less than 15 MANA on Amoy" : "A has at least 1 MANA on Amoy and 3 Credits", part: "given", actor: "A", async run() {
          quiet = afterSignIn(a.wallet.wanted);
          const mana = await chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "balanceOf", args: [a.address] });
          const credits = await creditsOf(a.key, a.address, sites);
          checkChoiceFunds(item, mana, credits);
          return formatEther(mana) + " MANA and " + credits + " Credits";
        },
      }, {
        name: "A searches the Shop in the lobby for " + item.name, part: "when", actor: "A", async run(s) {
          hud = await lobby(a, sites, s);
          await hud.getByRole("button", { name: /^Shop$/i }).click(wait);
          const shop = hud.getByRole("dialog", { name: /^Shop$/i });
          await visibleItems(shop, true);
          const card = await searchItem(a, sites, shop, item);
          chosen = (await card.textContent(wait) ?? "").trim();
          await card.click(wait);
          panel = shop.locator("aside").filter({ has: hud.getByTitle(chosen, { exact: true }) });
          await panel.waitFor(wait);
          return chosen;
        },
      }, {
        name: "Buy item opens Choose your payment method for item 0 of the expected collection", part: "then", actor: "A", async run() {
          choiceHeading(await openQuote(a, sites, panel, { ...item, name: chosen }));
          const mana = paymentRow(view(), "Polygon MANA");
          const credits = paymentRow(view(), "Credits");
          await credits.waitFor(wait);
          await mana.locator(":scope > span:last-child").getByTitle(item.mana + " MANA", { exact: true }).last().waitFor(wait);
          if (!short) await credits.locator(":scope > span:last-child").getByTitle(item.credits + " Credits", { exact: true }).last().waitFor(wait);
          return (await credits.innerText()).trim() + " · " + (await mana.innerText()).trim();
        },
      }, ...(short ? [{
        name: "Polygon MANA says Not enough MANA and can't be selected", part: "then" as const, actor: "A", async run() {
          const row = paymentRow(view(), "Polygon MANA");
          await row.getByText("Not enough MANA", { exact: true }).waitFor(wait);
          if (!await row.locator("input").isDisabled() || await row.locator("input").isChecked())
            throw new Error("The Shop let A select Polygon MANA");
        },
      }] : (["Polygon MANA", "Credits"] as const).map(method => ({
        name: "A selects " + method + " alone without confirming", part: "when" as const, actor: "A", async run() {
          await pickOnly(view(), method);
        },
      }))), {
        name: "Cancel returns to the Shop without asking the wallet", part: "then", actor: "A", async run() {
          await view().getByRole("button", { name: /^Cancel$/i }).click(wait);
          await view().waitFor({ ...wait, state: "hidden" });
          await panel.waitFor(wait);
          quiet();
        },
      }];
    },
  };
}

export const WORLD_CHOICES = [choices(dove), choices(jacket)];
