// The catalogue's area about an account whose wallet can't sign: it is locked, on another account, or not in this browser.
// Its owner still sees what it can do with its token, and is told what is missing. The wallet is asked for nothing in any of them.
import type { Locator, Page } from "playwright-core";
import { lockWallet, passLogin, switchAccount } from "./actor.mts";
import { mustSay, variants, type Variant } from "./case.mts";
import { STAGED_LISTING, STAGED_OFFER, STAGED_OWNER, triesToAccept } from "./cases-trade.mts";
import { losesSigner } from "./email.mts";
import type { StepTools } from "./evidence.mts";
import { holds, offered, onSale, sellPermission } from "./given.mts";
import { PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { appears, listToken, removeListing, tokenUrl, type Token } from "./shop.mts";

/** How long a page that goes somewhere else by itself is given to do it. */
const LEAVES_MS = 5_000;

/** What A does with a token of its own, from the page that has its button. `on`: the dialog it opens, by its test ids' prefix. */
type Action = {
  what: string;
  staged?: string;
  /** What the token needs first. */
  starts(c: Context, token: () => Token): Step[];
  page(c: Context, token: Token): string;
  button(page: Page): Locator;
  on: string;
  /** Its dialog, once A can go on in it. */
  form(page: Page): Locator;
  /** From its dialog to its end. */
  goesOn(c: Context, s: StepTools): Promise<string>;
};
/** The Shop's words when `work` ends without being done, which it has to. */
const stopped = (work: Promise<void>): Promise<string> =>
  work.then(() => {
    throw new Error("the Shop says that it is done");
  }, (e: Error) => e.message);
const SELLS: Action = {
  what: "Sell", on: "shop-sell",
  starts: (c) => [sellPermission(c, c.a, true)],
  page: (c, token) => tokenUrl(c.sites, token),
  button: (page) => page.getByTestId("owner-resell"),
  form: (page) => page.getByTestId("shop-sell").getByLabel("Price"),
  goesOn: (c, s) => stopped(listToken(c.a.page, c.price, s)),
};
const EDITS: Action = {
  what: "Edit price", on: "shop-sell", staged: STAGED_LISTING,
  starts: (c, token) => onSale(c, c.a, token, c.price),
  page: SELLS.page,
  button: (page) => page.getByTestId("owner-edit-price"),
  form: SELLS.form,
  goesOn: (c, s) => stopped(listToken(c.a.page, "1.5", s)),
};
const REMOVES: Action = {
  what: "Remove listing", on: "shop-remove", staged: STAGED_LISTING,
  starts: EDITS.starts,
  page: SELLS.page,
  button: (page) => page.getByTestId("owner-remove"),
  form: (page) => page.getByTestId("shop-remove"),
  goesOn: (c, s) => stopped(removeListing(c.a.page, s)),
};
const ACCEPTS: Action = {
  what: "Accept", on: "shop-accept", staged: STAGED_OFFER,
  starts: (c, token) => offered(c, c.b, c.a, token, c.price),
  page: (c, token) => `${tokenUrl(c.sites, token)}/bids`,
  button: (page) => page.getByRole("button", { name: /^Accept$/ }).first(),
  form: (page) => page.getByTestId("shop-accept-confirm"),
  async goesOn(c, s) {
    await appears(c.a.page, s, ACCEPTS.form(c.a.page).or(c.a.page.getByTestId("shop-accept-blocked")).first());
    return triesToAccept(c.a, c.price, s);
  },
};

/** Opens the page that has the button of `action`, which has to be there. */
async function finds(c: Context, action: Action, token: Token): Promise<Locator> {
  await c.a.page.goto(action.page(c, token));
  const button = action.button(c.a.page);
  await button.waitFor({ timeout: PAGE_MS }).catch(() => {
    throw new Error(`the page doesn't offer “${action.what}”`);
  });
  await button.scrollIntoViewIfNeeded();
  return button;
}
/** The dialog that says why it can't go on, and the button that would let it. */
async function toldBy(c: Context, s: StepTools, action: Action, words: RegExp, button: RegExp): Promise<string> {
  const dialog = c.a.page.getByTestId(`${action.on}-blocked`);
  await appears(c.a.page, s, dialog);
  const said = mustSay((await dialog.innerText()).replace(/\s+/g, " ").trim(), words);
  if (!(await dialog.getByRole("button", { name: button }).isVisible())) throw new Error(`${said}, with no way to go on`);
  return said;
}
const signsInButton = (page: Page) => page.getByRole("button", { name: "Sign in" }).or(page.getByRole("link", { name: "Sign in" })).first();
const accountButton = (page: Page) => page.getByRole("button", { name: /^Account: / }).first();
async function stillSignedIn(c: Context): Promise<void> {
  await c.a.page.goto(`${c.sites}/shop`);
  await accountButton(c.a.page).waitFor({ timeout: PAGE_MS });
}

/** With the page open, the wallet locks. */
const locked = (v: string, title: string, role: string, action: Action): Variant => ({
  v, title: `it is locked, and A ${title}`, roles: { a: role }, ...(action.staged ? { staged: action.staged } : {}),
  steps(c) {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      ...action.starts(c, () => token),
      {
        name: "A's wallet locks while the page is open", part: "given",
        actor: "A",
        async run() {
          await finds(c, action, token);
          await lockWallet(c.a);
          return `The page still offers “${action.what}”`;
        },
      },
      {
        name: `A presses ${action.what}, goes on, and is told to unlock the wallet`, part: "then",
        actor: "A",
        async run(s) {
          await action.button(c.a.page).click();
          return mustSay(await action.goesOn(c, s), /Unlock it, reconnect this site and try again/);
        },
      },
    ];
  },
});

/** The wallet moves to B's account while the page is open. */
const elsewhere = (v: string, title: string, role: string, action: Action): Variant => ({
  v, title: `it is on another account, and A ${title}`, roles: { a: role }, ...(action.staged ? { staged: action.staged } : {}),
  steps(c) {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      ...action.starts(c, () => token),
      {
        name: "A switches the wallet to another account while the page is open", part: "when",
        actor: "A",
        async run(s) {
          await finds(c, action, token);
          await s.shot("the page, before switching the account");
          await switchAccount(c.a, c.b.address);
          await c.a.page.waitForURL(/\/auth\/login/, { timeout: PAGE_MS });
          await c.a.page.getByTestId("login-page").waitFor({ timeout: PAGE_MS });
          return "The site opens the sign-in page, for the other account";
        },
      },
      {
        name: `A goes back without signing in, presses ${action.what}, and is told which account the wallet is on`, part: "then",
        actor: "A",
        async run(s) {
          const { page, wallet } = c.a;
          // The site may ask the other account to sign in once more.
          wallet.signsIn = true;
          await page.goto(action.page(c, token));
          const button = action.button(page);
          const login = page.getByTestId("login-page");
          await button.or(login).first().waitFor({ timeout: 30_000 }).catch(() => {});
          await page.waitForTimeout(LEAVES_MS);
          if (await login.isVisible()) throw new Error("the site opens the sign-in page again, so there is nothing to press");
          if (!(await button.isVisible())) throw new Error(`the page doesn't offer “${action.what}”, and shows A ${(await accountButton(page).isVisible()) ? "signed in" : "signed out"}`);
          await button.click();
          const [theirs, own] = [c.b.address, c.a.address].map((a) => a.slice(0, 6));
          return toldBy(c, s, action, new RegExp(`Your wallet is on ${theirs}\\S+, but you['’]re signed in as ${own}\\S+ Switch it back, or sign in with it`, "i"), new RegExp(`^Sign in as ${theirs}`, "i"));
        },
      },
    ];
  },
});

const withoutWallet = (c: Context): Step => ({
  name: "A comes back to a browser that no longer has the wallet, and is still signed in", part: "given",
  actor: "A",
  async run() {
    await c.a.losesWallet!();
    await stillSignedIn(c);
    if (await c.a.page.evaluate(() => "ethereum" in window)) throw new Error("the page still finds a wallet");
  },
});
const gone = (v: string, title: string, role: string, action: Action, what: string): Variant => ({
  v, title: `it isn't in this browser, and A ${title}`, roles: { a: role }, ...(action.staged ? { staged: action.staged } : {}),
  steps(c) {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      ...action.starts(c, () => token),
      withoutWallet(c),
      {
        name: `A presses ${action.what}, and is told that it needs a wallet in this browser`, part: "then",
        actor: "A",
        async run(s) {
          await (await finds(c, action, token)).click();
          return toldBy(c, s, action, new RegExp(`${what} needs a web3 wallet in this browser\\.`), /^Connect a wallet$/);
        },
      },
      {
        name: "“Connect a wallet” opens the sign-in page, and A is no longer signed in", part: "then",
        actor: "A",
        async run(s) {
          const { page } = c.a;
          await page.getByTestId(`${action.on}-blocked`).getByRole("button", { name: /^Connect a wallet$/ }).click();
          await page.waitForURL(/\/auth\/login/, { timeout: PAGE_MS });
          await page.getByTestId("login-page").waitFor({ timeout: PAGE_MS });
          await s.shot("the sign-in page");
          await page.goto(`${c.sites}/shop`);
          await signsInButton(page).or(accountButton(page)).first().waitFor({ timeout: PAGE_MS });
          if (await accountButton(page).isVisible()) throw new Error("A is still signed in");
        },
      },
    ];
  },
});

/** The site keeps the account's session, and its browser loses what signs for it. */
const noSigner = (v: string, title: string, role: string, action: Action): Variant => ({
  v, title: `an email account whose signer isn't in this browser ${title}`, roles: { a: `${role} with an email account` }, email: true, staged: [STAGED_OWNER, action.staged].filter(Boolean).join(" "),
  steps(c) {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      // It never let the marketplace sell anything, and gets no further than being told to sign in.
      ...(action === SELLS ? [] : action.starts(c, () => token)),
      {
        name: "A's browser loses what signs for it, and A is still signed in", part: "given",
        actor: "A",
        async run() {
          await losesSigner(c.a.page);
          await stillSignedIn(c);
        },
      },
      {
        name: `A presses ${action.what}, and is told to sign in again`, part: "then",
        actor: "A",
        async run(s) {
          await (await finds(c, action, token)).click();
          return toldBy(c, s, action, /Sign in again to continue\./, /^Sign in$/);
        },
      },
      {
        name: `A signs in again, and can ${action.what.toLowerCase()} it, which doesn't go on by itself`, part: "then",
        actor: "A",
        async run(s) {
          const { page } = c.a;
          await page.getByTestId(`${action.on}-blocked`).getByRole("button", { name: /^Sign in$/ }).click();
          await passLogin(c.a, s);
          await appears(page, s, action.button(page).or(action.form(page)).first());
          // One that went on by itself would ask for a signature, which this step doesn't expect.
          await page.waitForTimeout(LEAVES_MS);
          if (await action.form(page).isVisible()) return "It is open again, as it starts";
          await action.button(page).click();
          const blocked = page.getByTestId(`${action.on}-blocked`);
          await appears(page, s, action.form(page).or(blocked).first());
          if (await blocked.isVisible()) throw new Error(`the Shop still says “${(await blocked.innerText()).replace(/\s+/g, " ").trim()}”`);
          return `The page offers “${action.what}” again, and it opens`;
        },
      },
    ];
  },
});

export const CANNOT_SIGN: readonly Scenario[] = variants("UC-45", "The wallet can't sign", [
  locked("a", "puts an item up for sale", "sells it", SELLS),
  locked("b", "changes a price", "sells it", EDITS),
  locked("c", "takes a listing down", "sells it", REMOVES),
  locked("d", "accepts an offer", "accepts the offer", ACCEPTS),
  elsewhere("e", "puts an item up for sale", "sells it", SELLS),
  elsewhere("f", "accepts an offer", "accepts the offer", ACCEPTS),
  {
    v: "g", title: "it isn't in this browser, and A looks at what it can do", roles: { a: "looks at its token" }, staged: `${STAGED_LISTING} The offer is staged too.`,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...onSale(c, c.a, () => token, "2"),
        ...offered(c, c.b, c.a, () => token, c.price),
        withoutWallet(c),
        {
          name: "Its page still offers to change the price and to take it down", part: "then",
          actor: "A",
          onFailure: "goes on",
          async run() {
            for (const action of [EDITS, REMOVES]) await finds(c, action, token);
          },
        },
        ...[
          { name: "The sale's own page opens the sale", at: "sell", on: "shop-sell" },
          { name: "The removal's own page opens the removal", at: "cancel", on: "shop-remove" },
        ].map(({ name, at, on }): Step => ({
          name, part: "then",
          actor: "A",
          onFailure: "goes on",
          async run() {
            const { page } = c.a;
            await page.goto(`${tokenUrl(c.sites, token)}/${at}`);
            await page.getByTestId(on).or(page.getByTestId(`${on}-blocked`)).first().waitFor({ timeout: 30_000 }).catch(() => {
              throw new Error(new URL(page.url()).pathname.endsWith(`/${at}`) ? "the page opens nothing" : "the page goes somewhere else");
            });
          },
        })),
        {
          name: "The offers' own page lists the offer, with Accept", part: "then",
          actor: "A",
          run: async () => void (await finds(c, ACCEPTS, token)),
        },
      ];
    },
  },
  gone("h", "puts an item up for sale", "sells it", SELLS, "Listing an item"),
  gone("i", "accepts an offer", "accepts the offer", ACCEPTS, "Accepting an offer"),
  noSigner("j", "sells an item", "sells it", SELLS),
  noSigner("k", "accepts an offer", "accepts the offer", ACCEPTS),
]);
