import { readFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { BrowserContext, Page } from "playwright-core";
import { signIn } from "./actor.mts";
import { CREATOR_AND_BELL } from "./cases-creator.mts";
import type { StepTools } from "./evidence.mts";
import { bellRows, inbox, listenToBell, type Notice } from "./notifications.mts";
import { panelOf, type Context, type Person } from "./scenarios.mts";
import { throughSite } from "./stack-email.mts";
import type { Store } from "./stack-gateway.mts";
import { requireTrade as check } from "./stack-intent.mts";
import { saleFor, tradeCases } from "./stack-plan.mts";
import { relayOrigin } from "./stack-send.mts";
import { guardedReads, tradeNotices } from "./stack-trade.mts";

type Window = { page: Page; context: BrowserContext; signer: { signed(): boolean; wallet: Pick<Person["wallet"], "signsIn"> } };
/** What one person's bell showed, and what the site's signed inbox gave that person. */
export type Bell = { address: string; listed: string[]; rows: string[]; inbox: Notice[] };
export type StoredNotice = Pick<Notice, "id" | "type"> & { address: string; title: string; link: string };

/** Every notification in the local database, the newest first, as the site orders them. */
export const storedNotices = "SELECT coalesce(json_agg(json_build_object('id', id, 'type', type, 'address', address, 'title', metadata->>'title', " +
  "'link', metadata->>'link') ORDER BY occurred_at DESC, id DESC), '[]') FROM social.notifications";

/** The bell, the inbox and the database must agree, and hold exactly what the sale before them causes. */
export function rightBells(sites: string, collection: string, stored: StoredNotice[], a: Bell, b: Bell) {
  const sale = saleFor("UC-34a")!;
  tradeNotices(sale, tradeCases[sale].end, sites, collection, a.inbox, b.inbox);
  check(stored.length === a.inbox.length + b.inbox.length);
  for (const bell of [a, b]) {
    const own = stored.filter(n => n.address.toLowerCase() === bell.address.toLowerCase());
    check(own.length === bell.inbox.length && own.length === bell.listed.length && own.length === bell.rows.length);
    for (const [i, n] of own.entries()) {
      const { id, type, metadata } = bell.inbox[i];
      check(n.id === id && n.id === bell.listed[i] && n.type === type && n.title === metadata.title && n.link === metadata.link &&
        bell.rows[i].includes(n.title));
    }
  }
}

/** The sale is over and its guard spent. Here each person only signs in and opens the bell. */
export async function bellJourney(store: Store, port: number, a: Window, b: Window, stored: () => StoredNotice[], progress: (step: number) => void) {
  const { gate, inboxes, collection } = store;
  check(gate && inboxes);
  gate.complete();
  const sites = relayOrigin("https://127.0.0.1:" + port, port);
  const ca = readFileSync(store.root + "/cert");
  for (const net of ["amoy", "sepolia"] as const) await throughSite(sites, port, ca, net);
  const person = (who: "a" | "b", { page, signer }: Window) => {
    listenToBell(page);
    return { page, name: who.toUpperCase(), address: store.lane.actors[who].address, key: inboxes[who], wallet: signer.wallet } as unknown as Person;
  };
  const c = { sites, gas: false, a: person("a", a), b: person("b", b) } as Context;
  const tools = { async shot() {}, async screen() {} } as unknown as StepTools;
  const previous = getCACertificates(), original = globalThis.fetch;
  setDefaultCACertificates([ca]);
  globalThis.fetch = guardedReads(sites, port, () => { gate.refuse(); throw Error("Direct action refused"); });
  try {
    for (const [x, window] of [[c.a, a], [c.b, b]] as const) {
      console.log(x.name + " signs in with a fresh local wallet");
      await signIn(x, sites, 5000);
      check(window.signer.signed());
    }
    const steps = CREATOR_AND_BELL.find(test => test.id === "UC-34a")!.steps(c);
    check(steps.length === 2 && steps.map(step => step.actor).join() === "A,B");
    const bells: Bell[] = [];
    for (const [index, step] of steps.entries()) {
      await store.verify();
      progress(index + 1);
      console.log(step.name);
      await step.run(tools);
      const x = [c.a, c.b][index];
      bells.push({ address: x.address, listed: bellRows(x.page).map(row => row.id),
        rows: await panelOf(x).getByRole("listitem").allInnerTexts(), inbox: await inbox(x.key, sites) });
    }
    rightBells(sites, collection, stored(), bells[0], bells[1]);
    console.log("The bells show exactly the three local notifications");
    // A page that is still open could ask for something after the last checks.
    await a.context.close();
    await b.context.close();
    await gate.verifyTrade();
    gate.complete();
  } finally {
    globalThis.fetch = original;
    setDefaultCACertificates(previous);
  }
}
