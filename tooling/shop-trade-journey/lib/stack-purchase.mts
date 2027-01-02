import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright-core";
import { signIn } from "./actor.mts";
import { BUY_NEW } from "./cases-new.mts";
import type { StepTools } from "./evidence.mts";
import { clientAt } from "./funding.mts";
import { inbox } from "./notifications.mts";
import { placeOf } from "./places.mts";
import { manaPermission, owned } from "./case.mts";
import { STORE } from "./stops.mts";
import { copyPage } from "./watch.mts";
import { priceIn, type Token } from "./shop.mts";
import { buyOne, type Step, CREATOR_NOTICE, nothingElse, opensBell, panelOf, type Context, type Person } from "./scenarios.mts";
import type { Mail } from "./email.mts";
import type { Store, LocalReads } from "./stack-gateway.mts";
import { ReadFailure } from "./stack-life.mts";
import { relayOrigin } from "./stack-send.mts";

type Window = {
  page: Page; context: BrowserContext;
  mail?: Mail;
  signer: { signed(): boolean; wallet: { signsIn?: boolean } };
  enable(value: boolean): void;
};

export const captureMask = /0x[a-f0-9]{2,}|[a-f0-9]{4,}(?:…|\.{3})[a-f0-9]{3,}/i;

// The first shot precedes the Sign in click. Later prompts can disappear during the redirect.
export function loginPictures(before: () => Promise<void>): Pick<StepTools, "shot" | "screen"> {
  let taken = false;
  return {
    async screen() {},
    async shot() {
      if (taken) return;
      taken = true;
      await before();
    },
  };
}

export async function localPicture(page: Page, sites: string, simulated: boolean, missed?: (note: string) => void, timeout?: number) {
  function checkPage() {
    const url = new URL(page.url());
    if (url.origin !== sites || !(url.pathname === "/shop" || url.pathname.startsWith("/shop/") ||
        (missed && ["/auth/login", "/auth/quick-setup"].includes(url.pathname)))) throw Error("Unexpected capture page");
  }
  checkPage();
  // Hide background frames in place so their boxes cannot obscure a foreground dialog.
  const mask = [...(simulated ? [page.getByText(/@|local-simulated-|\b\d{6}\b/)] : []),
    page.getByText(captureMask), page.locator('[aria-label^="Account: "]')];
  let png: Buffer;
  try {
    png = await page.screenshot({ timeout: missed ? 1500 : timeout, animations: "disabled", maskColor: "#292337", mask,
      style: "iframe, input, textarea { visibility: hidden !important }" });
  } catch (error) {
    if (!missed || error instanceof ReadFailure || (error instanceof Error && error.name === "AbortError")) throw error;
    checkPage();
    missed("A sign-in picture couldn't be taken");
    return;
  }
  checkPage();
  return png;
}

function pictures(sites: string, simulated: boolean) {
  const folder = mkdtempSync(join(tmpdir(), "shop-captures-"));
  console.log("Private captures in", folder);
  let count = 0;
  return async (page: Page, step: number, actor: string, missed?: (note: string) => void) => {
    const png = await localPicture(page, sites, simulated, missed);
    if (!png) return;
    writeFileSync(join(folder, String(++count).padStart(3, "0") + "-" + step + "-" + actor + ".png"),
      png, { mode: 0o600, flag: "wx" });
  };
}

async function emailHeader(buyer: Person) {
  const { page, address } = buyer;
  const label = await page.locator('button[aria-label^="Account: "]:visible').first().getAttribute("aria-label", { timeout: 5000 });
  const expected = "Account: " + address.slice(0, 6) + "..." + address.slice(-4);
  if (label?.split(",")[0]?.toLowerCase() !== expected.toLowerCase() ||
      await page.locator('[data-testid^="navbar-mana-"]:visible').count() ||
      await page.evaluate(() => "ethereum" in window))
    throw Error("Unexpected email account header");
}

export function shownBalance(values: string[], expected: 0 | 1) {
  if ((expected && !values.length) || !values.every(v =>
    v.replace(/\s/g, "").toLowerCase().replace(/^my/, "") === "manabalance:" + expected))
    throw Error("Wrong MANA balance on the page");
  return values.length > 0;
}

function emailSteps(c: Context): Step[] {
  const buyer = c.b, { page } = buyer;
  let token: Token;
  const count = copyPage(c, buyer, () => token);
  const balances = () => page.locator('[data-testid$="-balance"]:visible').filter({ hasText: /mana balance/i }).allInnerTexts();
  return [
    manaPermission(c, buyer, STORE, "the Collection Store", false),
    { name: "The email buyer sees 1 MANA and buys one copy", part: "when", actor: buyer.name,
      async run(s) {
        let checked = false;
        const tools = { ...s, async shot(caption: string) {
          if (s.permissions() && !checked) {
            checked = shownBalance(await balances(), 1);
            await emailHeader(buyer);
          }
          await s.shot(caption);
        } };
        const bought = await buyOne(c, tools, "mana", undefined, buyer, c.item, amount => {
          if (priceIn(amount) !== 1) throw Error("Unexpected purchase price");
        });
        if (!checked || s.permissions() !== 1) throw Error("Missing authorization");
        token = bought.token;
      } },
    { name: "The email buyer paid 1 MANA and the top bar shows no MANA", part: "then", actor: buyer.name,
      async run() {
        await emailHeader(buyer);
        console.log(shownBalance(await balances(), 0) ? "The buyer sees 0 MANA" : "No MANA balance shown after purchase");
      } },
    { ...count, async run(s) {
      await count.run(s);
      await emailHeader(buyer);
    } },
    owned(c, buyer, () => token),
  ];
}

export async function purchaseJourney(store: Store, port: number, a: Window, b: Window, progress: (n: number) => void, local?: LocalReads) {
  const { gate, inboxes } = store;
  if (!gate || !inboxes) throw Error("Missing purchase fixture");
  const sites = relayOrigin("https://127.0.0.1:" + port, port);
  const capture = pictures(sites, !!local);
  const actor = (who: "a" | "b", window: Window) => ({
    page: window.page, name: who.toUpperCase(), address: who === "b" ? store.buyer.address : store.lane.actors.a.address,
    mail: window.mail,
    key: inboxes[who], relay: who === "b" ? gate.relay : [],
    wallet: Object.assign(window.signer.wallet, { sent: [] }),
  } as unknown as Person);
  // gas=false makes the precondition read-only. Only the page can request the two relay calls.
  const c: Context = { sites, a: actor("a", a), b: actor("b", b), gas: false, known: new Set(),
    chain: clientAt(placeOf(80002), sites + "/rpc/amoy"), price: "1", topup: "0",
    item: { contract: store.collection, itemId: "0" } };
  let permissions = 0, number = 0, current = c.b;
  const shot = () => capture(current.page, number, current.name);
  let dialog = "";
  const tools: StepTools = {
    shot, async screen() {
      const shown = await current.page.locator('[role="dialog"]').first().innerText({ timeout: 200 }).catch(() => "");
      if (shown && shown !== dialog && new URL(current.page.url()).pathname.startsWith("/shop/")) {
        dialog = shown;
        await shot();
      }
    }, note() {},
    dispatched() { throw Error("Unexpected direct payment"); },
    sent() { throw Error("Unexpected direct payment"); },
    permission() { if (++permissions !== 1) throw Error("Repeated approval"); },
    permissions: () => permissions,
    async wait(_what, probe, ms) {
      const until = Date.now() + ms;
      do {
        const value = await probe();
        if (value !== undefined) return value;
        await sleep(250);
      } while (Date.now() < until);
      throw Error("Local observation timed out");
    },
  };
  // The standalone launcher uses fetch for the existing API and signed inbox checks.
  const previous = getCACertificates();
  setDefaultCACertificates([readFileSync(store.root + "/cert", "utf8")]);
  try {
    for (const x of [c.a, c.b]) {
      await store.verify();
      if (local && x === c.b) {
        progress(++number);
        console.log("The local buyer signs in with a simulated login");
        await signIn(x, sites, 5000, loginPictures(() => capture(x.page, number, x.name, console.log)));
        b.signer.signed();
        local.signedIn = true;
        await shot();
      } else await signIn(x, sites, 5000);
      if ((await inbox(x.key, sites)).length) throw Error("Expected an empty inbox");
    }
    if (!a.signer.signed() || !b.signer.signed()) throw Error("Incomplete login");
    const steps = local ? emailSteps(c) : BUY_NEW.find(test => test.id === "UC-01a")!.steps(c);
    if (steps.length !== 5) throw Error("Unexpected purchase steps");
    for (const [index, step] of steps.entries()) {
      progress(++number);
      await store.verify();
      console.log(step.name);
      b.enable(index === 1);
      try {
        await step.run(tools);
      } finally {
        b.enable(false);
        await shot();
      }
      if (index >= 1) gate.complete();
    }
    for (current of [c.a, c.b]) {
      console.log(current.name, "checks the bell");
      progress(++number);
      if ((await opensBell(c, current, tools)).length) throw Error("Unexpected notification in bell");
      await panelOf(current).getByRole("heading", { name: "No Notifications Yet" }).waitFor({ timeout: 10_000 });
      await shot();
    }
    progress(++number);
    const quiet = nothingElse(c);
    console.log(quiet.name);
    await quiet.run(tools);
    for (const x of [c.a, c.b]) await capture(x.page, number, x.name);
    await a.context.close();
    await b.context.close();
    console.log("Mined approval and purchase", gate.complete());
    for (const { what, why } of CREATOR_NOTICE) console.log("Not covered", what, why);
  } finally {
    setDefaultCACertificates(previous);
  }
}
