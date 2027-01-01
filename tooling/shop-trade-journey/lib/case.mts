// What the catalogue's use cases share: how a variant is written, what the ones that can't run yet wait for, and the
// checks that many of them make.
import { encodeFunctionData, erc20Abi, parseEther, toHex } from "viem";
import { signIn } from "./actor.mts";
import type { StepTools } from "./evidence.mts";
import { isSet, permit, type Permission } from "./direct.mts";
import { AMOY } from "./places.mts";
import { inMyItems, PAGE_MS, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { seenByShop } from "./shop-node.mts";
import { appears, catalogue, text, type Item, type ItemRow, type Token } from "./shop.mts";
import { seesAllowance, seesMana, seesOnChain } from "./stage.mts";

export const INBOX = "its steps for an account that signs in by email";
export const TRANSAK = "Transak, which the site has no settings for";
export const SALES = "the site's list of sales, which is turned off there";
export const CREATOR = "the creator's collections on Amoy, approved by a curator";
export const GAS = "a pass that spends gas: it needs a transfer or a cancellation to really happen on chain";
export const WHO_PAID = "a pass that spends gas: only a payment that is made shows who paid for it";
export const TWO_DAYS = "two runs, a day apart: it has to expire by itself";
export const DOLLARS = "dollar prices, which can't be checked on this site";

/** The permission as the case needs it: turned on or off in a run that sends, and only looked at in one that doesn't. */
export async function startsWith(c: Context, x: Person, p: Permission, on: boolean): Promise<string> {
  const changed = c.gas && (await permit(c, x, p, on));
  if (!c.gas && !(await isSet(c, x, p, on))) throw new Error(`the permission isn't fully ${on ? "on" : "off"}`);
  if (changed) await seenByShop(c.chain, `${x.name}'s permission`, (chain) => isSet({ ...c, chain }, x, p, on));
  return `The permission is ${on ? "on" : "off"}${changed ? ", which it wasn't before" : ""}`;
}
/** `x` starts with, or without, the permission for a contract to spend its MANA. */
export const manaPermission = (c: Context, x: Person, spender: string, where: string, on: boolean): Step => ({
  name: `${x.name} ${on ? "lets" : "doesn't let"} ${where} spend its MANA`, part: "given",
  actor: "Chain",
  run: () => startsWith(c, x, { what: "MANA", for: spender }, on),
});
/** What only a run that sends can show: without gas, all of it waits for one. */
export const needsGas = (v: Variant, blocked: string): Variant => ({ ...v, blocked, steps: (c) => v.steps(c).map((s) => (c.gas ? s : { ...s, blocked: true as const })) });
/** A step that waits for something the site or the tests don't have yet. */
export const later = (name: string, part: Step["part"], actor: string): Step => ({ name, part, actor, blocked: true, run: () => Promise.reject(new Error("blocked")) });

/** An item of the catalogue for a case, found when it runs: what is on sale there changes. */
export async function pick(sites: string, what: string, query: string, fits: (r: ItemRow) => boolean): Promise<ItemRow> {
  const found = (await catalogue(sites, query)).find(fits);
  if (!found) throw new Error(`the site has no ${what} today`);
  return found;
}
export const asItem = (r: ItemRow): Item => ({ contract: r.contractAddress.toLowerCase(), itemId: r.itemId });
export const fromStore = (r: ItemRow) => r.priceCurrency === "MANA" && !r.tradeId && r.available > 0;

/** What follows a purchase of one item, whichever way it was paid. */
export const owned = (c: Context, x: Person, token: () => Token, shelf?: string): Step => ({ name: `${x.name} sees it in My items`, part: "then", actor: x.name, run: (s) => inMyItems(c, s, x, [token()], shelf) });

export const errorSaid = async (x: Person, s: StepTools): Promise<string> => {
  await appears(x.page, s, x.page.getByTestId("buy-error"));
  return text(x.page, "buy-error");
};
/** The dialog that says why it can't go on: its words, with the one that must be there. */
export const mustSay = (words: string, wanted: RegExp) => {
  if (!wanted.test(words)) throw new Error(`the Shop says “${words}”`);
  return `The Shop says “${words}”`;
};
export type Variant = Omit<Scenario, "id" | "uc" | "title"> & { v: string; title: string };
/** A use case's variants, numbered as in the catalogue. */
export const variants = (uc: string, title: string, list: Variant[]): Scenario[] => list.map(({ v, ...rest }) => ({ ...rest, id: `${uc}${v}`, uc: `${uc}${v}`, title: `${title}: ${rest.title}` }));

export const NAME_LISTINGS = ["9000", "9500"] as const;
export const STAGED_FUNDS = "Staged: the MANA of the email account, which holds none. Only this run's window sees it.";
/** A signs in on the page itself, with the code that comes to its inbox. */
export const signsInByEmail = (c: Context): Step => ({
  name: "A signs in with the code from the email", part: "given",
  actor: "A",
  run: (s) => signIn(c.a, c.sites, 5_000, s),
});
/** The page shows it to hold this much, in a run that sends nothing. */
export const seesFunds = (c: Context, x: Person, mana: string, at = AMOY): Step => ({
  name: `${x.name} holds ${mana} MANA`, part: "given",
  actor: "Staged",
  async run() {
    if (!x.wallet.holds) throw new Error("what an account holds is staged only in a run that sends nothing");
    const wei = parseEther(mana);
    if (x.mail || at === AMOY) return seesMana(x.page, x.address, wei, at);
    const balance = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [x.address] }).toLowerCase();
    await seesOnChain(x, at, (to, data) => (to === at.mana && data.toLowerCase() === balance ? toHex(wei, { size: 32 }) : null));
  },
});

export const STAGED_PERMISSION = "Staged: its permission to spend that MANA, too.";
/** The page shows it to let `spender` spend 5 MANA, in a run that sends nothing. */
export const seesPermission = (c: Context, x: Person, spender: string, where: string, at = AMOY): Step => ({
  name: `${x.name} lets ${where} spend its MANA`, part: "given",
  actor: "Staged",
  run: () => seesAllowance(x, spender, parseEther("5"), at),
});

/** Before its steps are written, the sign-in page is as far as an email or a social account goes. */
export const emailAccount = (c: Context, then: string[]): Step[] => [
  {
    name: "A opens the sign-in page, which offers an email", part: "given",
    actor: "A",
    async run(s) {
      await c.a.page.goto(`${c.sites}/shop`);
      await c.a.page.getByRole("button", { name: "Sign in" }).or(c.a.page.getByRole("link", { name: "Sign in" })).first().click();
      await c.a.page.waitForURL(/\/auth\/login/, { timeout: PAGE_MS });
      await c.a.page.getByTestId("login-page").waitFor({ timeout: PAGE_MS });
      await s.shot("the sign-in page");
      if (!(await c.a.page.getByRole("textbox").or(c.a.page.getByRole("button", { name: /email/i })).first().isVisible())) throw new Error("the sign-in page offers no email");
    },
  },
  ...then.map((name, n) => later(name, n < then.length - 1 ? "when" : "then", "A")),
];
export const byEmail = (v: string, title: string, blocked: string, then: string[], role = "buys the item"): Variant => ({ v, title, roles: { a: `${role} with an email account` }, signedOut: ["a"], blocked, steps: (c) => emailAccount(c, then) });
export const waits = (v: string, title: string, blocked: string, given: string, when: string, then: string, roles: Scenario["roles"] = { a: "buys the item" }): Variant => ({
  v, title, roles, blocked, steps: () => [later(given, "given", "A"), later(when, "when", "A"), later(then, "then", "A")],
});

