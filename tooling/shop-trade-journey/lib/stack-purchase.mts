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
import { CREATOR_NOTICE, nothingElse, opensBell, panelOf, type Context, type Person } from "./scenarios.mts";
import type { Store } from "./stack-gateway.mts";
import { relayOrigin } from "./stack-send.mts";

type Window = {
  page: Page; context: BrowserContext;
  signer: { signed(): boolean; wallet: { signsIn: boolean } };
  enable(value: boolean): void;
};

export const captureMask = /0x[a-f0-9]{2,}|[a-f0-9]{4,}(?:…|\.{3})[a-f0-9]{3,}/i;

function pictures(sites: string) {
  const folder = mkdtempSync(join(tmpdir(), "shop-captures-"));
  console.log("Private captures in", folder);
  let count = 0;
  return async (page: Page, step: number, actor: string) => {
    const url = new URL(page.url());
    if (url.origin !== sites || !url.pathname.startsWith("/shop")) throw Error("Unexpected capture page");
    // Hide background frames in place so their boxes cannot obscure a foreground dialog.
    const png = await page.screenshot({
      animations: "disabled", style: "iframe, input, textarea { visibility: hidden !important }",
      maskColor: "#292337", mask: [page.getByText(captureMask), page.locator('[aria-label^="Account: "]')],
    });
    writeFileSync(join(folder, String(++count).padStart(3, "0") + "-" + step + "-" + actor + ".png"),
      png, { mode: 0o600, flag: "wx" });
  };
}

export async function purchaseJourney(store: Store, port: number, a: Window, b: Window, progress: (n: number) => void) {
  const { gate, inboxes } = store;
  if (!gate || !inboxes) throw Error("Missing purchase fixture");
  const sites = relayOrigin("https://127.0.0.1:" + port, port);
  const capture = pictures(sites);
  const actor = (who: "a" | "b", window: Window) => ({
    page: window.page, name: who.toUpperCase(), address: store.lane.actors[who].address,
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
      await signIn(x, sites, 5000);
      if ((await inbox(x.key, sites)).length) throw Error("Expected an empty inbox");
    }
    if (!a.signer.signed() || !b.signer.signed()) throw Error("Incomplete login");
    const scenario = BUY_NEW.find(test => test.id === "UC-01a")!;
    const steps = scenario.steps(c);
    if (steps.length !== 5) throw Error("Unexpected purchase steps");
    for (const step of steps) {
      progress(++number);
      await store.verify();
      console.log(step.name);
      b.enable(number === 2);
      try {
        await step.run(tools);
      } finally {
        b.enable(false);
        await shot();
      }
      if (number >= 2) gate.complete();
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
