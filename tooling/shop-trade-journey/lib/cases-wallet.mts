// The catalogue's area about an account whose wallet can't sign: it is locked, on another account, or not in this browser.
// A wallet that says it locked, or that it moved to another account, ends the session. Without that, the owner still sees what
// it can do with its token, and is told what is missing. The wallet is asked for no signature and no transaction in any of them,
// other than the sign-in that the site starts by itself for the other account.
import type { Locator, Page } from "playwright-core";
import { lockWallet, passLogin, switchAccount } from "./actor.mts";
import { mustSay, variants, type Variant } from "./case.mts";
import { STAGED_LISTING, STAGED_OFFER, STAGED_OWNER } from "./cases-trade.mts";
import { losesSigner } from "./email.mts";
import type { StepTools } from "./evidence.mts";
import { holds, offered, onSale, sellPermission } from "./given.mts";
import { PAGE_MS, type Context, type Scenario, type Step } from "./scenarios.mts";
import { appears, tokenUrl, type Token } from "./shop.mts";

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
  /** Its page is only for who is signed in: the Shop's first page opens in its place for anyone else. */
  signedInOnly?: true;
};
/** `form`: what its dialog shows once A can go on in it. */
type Opens = Action & { form(page: Page): Locator };
const SELLS: Opens = {
  what: "Sell", on: "shop-sell",
  starts: (c) => [sellPermission(c, c.a, true)],
  page: (c, token) => tokenUrl(c.sites, token),
  button: (page) => page.getByTestId("owner-resell"),
  form: (page) => page.getByTestId("shop-sell").getByLabel("Price"),
};
const EDITS: Action = {
  what: "Edit price", on: "shop-sell", staged: STAGED_LISTING,
  starts: (c, token) => onSale(c, c.a, token, c.price),
  page: SELLS.page,
  button: (page) => page.getByTestId("owner-edit-price"),
};
const REMOVES: Action = {
  what: "Remove listing", on: "shop-remove", staged: STAGED_LISTING,
  starts: EDITS.starts,
  page: SELLS.page,
  button: (page) => page.getByTestId("owner-remove"),
};
const ACCEPTS: Opens = {
  what: "Accept", on: "shop-accept", staged: STAGED_OFFER,
  starts: (c, token) => offered(c, c.b, c.a, token, c.price),
  page: (c, token) => `${tokenUrl(c.sites, token)}/bids`,
  button: (page) => page.getByRole("button", { name: /^Accept$/ }).first(),
  form: (page) => page.getByTestId("shop-accept-confirm"),
  signedInOnly: true,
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

/** A is signed out where it was, or on the Shop's first page, and can't do it any more. */
async function signedOut(c: Context, action: Action, token: Token): Promise<string> {
  const { page } = c.a;
  await signsInButton(page).waitFor({ timeout: PAGE_MS });
  // Time to go somewhere else, or to ask the wallet for something, which would fail the step.
  await page.waitForTimeout(LEAVES_MS);
  if (await accountButton(page).isVisible()) throw new Error("the page still shows A signed in");
  const [at, stays] = [page.url(), action.page(c, token)].map((url) => new URL(url).pathname);
  if (at !== (action.signedInOnly ? "/shop/overview" : stays)) throw new Error(`the page goes to ${at}`);
  if (await action.button(page).isVisible()) throw new Error(`the page still offers “${action.what}”`);
  return "The wallet was asked to sign or send nothing";
}
const outAt = (c: Context, action: Action, token: () => Token): Step => ({
  name: action.signedInOnly ? "A is signed out, and the Shop's first page opens" : `A is signed out there, and the page no longer offers “${action.what}”`, part: "then",
  actor: "A",
  run: () => signedOut(c, action, token()),
});

/** With the page open, the wallet locks and says so. */
const locked = (v: string, title: string, action: Action): Variant => ({
  v, title: `it locks ${title}`, roles: { a: "owns the item" }, ...(action.staged ? { staged: action.staged } : {}),
  steps(c) {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      ...action.starts(c, () => token),
      {
        name: "A's wallet locks while the page is open", part: "when",
        actor: "A",
        async run(s) {
          await finds(c, action, token);
          await s.shot("the page, before the wallet locks");
          await lockWallet(c.a);
        },
      },
      outAt(c, action, () => token),
    ];
  },
});

/** With the page open, the wallet moves to B's account and says so. */
const elsewhere = (v: string, title: string, action: Action): Variant => ({
  v, title: `it moves to another account ${title}`, roles: { a: "owns the item" }, ...(action.staged ? { staged: action.staged } : {}),
  steps(c) {
    let token!: Token;
    const signInOpens = async (s: StepTools) => {
      await c.a.page.waitForURL(/\/auth\/login/, { timeout: PAGE_MS });
      // The page's address says that it is for another account of the wallet.
      if (new URL(c.a.page.url()).searchParams.get("walletSwitch") !== "1") throw new Error("the sign-in page opens as for anyone who is signed out");
      await c.a.page.getByTestId("login-page").waitFor({ timeout: PAGE_MS });
      await s.shot("the sign-in page");
      await c.a.page.waitForTimeout(LEAVES_MS);
      return "The wallet was asked to sign or send nothing, other than to sign in";
    };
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
          // Nothing asks to sign in with it there, so a request to would be one too many.
          if (action.signedInOnly) delete c.a.wallet.signsIn;
        },
      },
      ...(action.signedInOnly ? [outAt(c, action, () => token)] : [
        { name: "The sign-in page opens, for the other account", part: "then", actor: "A", run: signInOpens } satisfies Step,
        {
          name: "A goes back without signing in, and the sign-in page opens again", part: "then",
          actor: "A",
          async run(s) {
            // The site may ask the other account to sign in once more.
            c.a.wallet.signsIn = true;
            await c.a.page.goto(action.page(c, token));
            return signInOpens(s);
          },
        } satisfies Step,
      ]),
    ];
  },
});

const NEEDS_WALLET = /needs a web3 wallet in this browser\./;
const CONNECTS = /^Connect a wallet$/;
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
          return toldBy(c, s, action, new RegExp(`${what} ${NEEDS_WALLET.source}`), CONNECTS);
        },
      },
      {
        name: "“Connect a wallet” opens the sign-in page, and A is no longer signed in", part: "then",
        actor: "A",
        async run(s) {
          const { page } = c.a;
          await page.getByTestId(`${action.on}-blocked`).getByRole("button", { name: CONNECTS }).click();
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
const noSigner = (v: string, title: string, role: string, action: Opens): Variant => ({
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
          const [dialog, blocked] = [page.getByTestId(action.on), page.getByTestId(`${action.on}-blocked`)];
          await appears(page, s, action.button(page).or(dialog).or(blocked).first());
          // One that went on by itself would ask for a signature, which this step doesn't expect.
          await page.waitForTimeout(LEAVES_MS);
          // The sign-in may come back to the dialog, which covers the button.
          const opened = await dialog.or(blocked).first().isVisible();
          if (!opened) await action.button(page).click();
          await appears(page, s, action.form(page).or(blocked).first());
          if (await blocked.isVisible()) throw new Error(`the Shop still says “${(await blocked.innerText()).replace(/\s+/g, " ").trim()}”`);
          return opened ? "It is open again, as it starts" : `The page offers “${action.what}” again, and it opens`;
        },
      },
    ];
  },
});

export const CANNOT_SIGN: readonly Scenario[] = variants("UC-45", "The wallet can't sign", [
  locked("a", "on the page of an item that A could sell, and A is signed out", SELLS),
  locked("b", "on the page of an item that A could change the price of, and A is signed out", EDITS),
  locked("c", "on the page of an item that A could take off sale, and A is signed out", REMOVES),
  locked("d", "on the offers that A could accept, and A is signed out", ACCEPTS),
  elsewhere("e", "on the page of an item that A could sell, and the site asks to sign in", SELLS),
  elsewhere("f", "on the offers that A could accept, and A is signed out", ACCEPTS),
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
          { name: "The sale's own page says that it needs a wallet in this browser", at: "sell", action: EDITS },
          { name: "The removal's own page says that it needs a wallet in this browser", at: "cancel", action: REMOVES },
        ].map(({ name, at, action }): Step => ({
          name, part: "then",
          actor: "A",
          onFailure: "goes on",
          async run(s) {
            await c.a.page.goto(`${tokenUrl(c.sites, token)}/${at}`);
            return toldBy(c, s, action, NEEDS_WALLET, CONNECTS);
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
