import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Page, Route } from "playwright-core";
import { signIn } from "./actor.mts";
import { CART_AND_CREDITS } from "./cases-cart.mts";
import { CREATOR_AND_BELL } from "./cases-creator.mts";
import { WITH_CREDITS } from "./cases-credits.mts";
import { TRADES } from "./cases-trade.mts";
import { saveRecord, type StepTools } from "./evidence.mts";
import { inbox, listenToBell } from "./notifications.mts";
import { renderReport, type RunRecord, type StepRecord } from "./report.mts";
import { nothingElse, opensBell, panelOf, watchBell, type Context, type Person, type Step } from "./scenarios.mts";
import { untilReload } from "./shop.mts";
import { throughSite } from "./stack-email.mts";
import type { Store } from "./stack-gateway.mts";
import { asksPermission, isOffer, itemsOf, planFor, sellsItem, tradeCases, type TradeId } from "./stack-plan.mts";
import { requireTrade as check, tradePath } from "./stack-intent.mts";
import { localPicture, loginPictures } from "./stack-purchase.mts";
import { creditTopup } from "./stack-credits.mts";
import { relayOrigin, relayPath } from "./stack-send.mts";
import { guardedReads, tradeChain, tradeNotices, tradeRead, tradeRequest, tradeSource, tradeWallet } from "./stack-trade.mts";

export type TradeEvidence = { answered: number; ethereum: number; onStop?: () => Promise<void> };
export type TradeRun = { id: TradeId; revision: string; api: number };
type Who = "a" | "b";
type Window = {
  page: Page; context: BrowserContext;
  signer: { signed(): boolean; wallet: Pick<Person["wallet"], "signsIn"> };
  enable(value: boolean): void;
};

/** The steps that the public run has for a case. Each local case has exactly one. */
export function scenarioFor(id: TradeId) {
  const found = [...TRADES, ...CART_AND_CREDITS, ...WITH_CREDITS, ...CREATOR_AND_BELL].filter(s => s.id === id);
  check(found.length === 1);
  return found[0];
}

/** What the local run does of them. The public run ends UC-22a by turning its permission off again. The fork is thrown away, so this one doesn't. */
export function stepsFor(id: TradeId, c: Context) {
  const steps = scenarioFor(id).steps(c);
  if (sellsItem(id)) check(steps.pop()?.part === "after");
  return steps;
}

export function tradeJourney(store: Store, port: number, { id, revision, api }: TradeRun, evidence: TradeEvidence) {
  const { gate, inboxes, collection } = store;
  check(gate?.browserTrade && inboxes);
  const sites = relayOrigin("https://127.0.0.1:" + port, port);
  const stop = (): never => { gate.refuse(); throw Error("Direct action refused"); };
  const chain = tradeChain(sites, port, stop);
  let c: Context, phase = 0;
  // When the picture before the press was taken. The press comes right after it.
  let pressed: number | undefined;
  const { end, buyer } = tradeCases[id], credits = end === "credited", offer = isOffer(id), planned = planFor(id).length;
  async function notices(state: typeof end) {
    const [a, b] = await Promise.all([c.a, c.b].map(x => inbox(x.key, sites)));
    tradeNotices(id, state, sites, collection, a, b);
    return a;
  }
  const submit = gate.page(port, api, async state => { await notices(state); }, () => pressed);
  function person(who: Who, window: Window): Person {
    listenToBell(window.page);
    const address = store.lane.actors[who].address;
    const wallet = Object.assign(tradeWallet(window.signer.wallet, stop), {
      address, chainId: () => chain.chain.id, holds: false, lost: 0,
      bound: [], signed: [], discounts: [], rentals: [], credits: [], reads: [],
    });
    return { page: window.page, context: window.context, name: who.toUpperCase(), address,
      key: inboxes![who], wallet, relay: [], relayed: [], cut: [], filmedFrom: 0 };
  }
  return {
    async ask(who: Who, url: string, enabled: boolean, params: unknown[]) {
      tradeSource(id, sites, collection, who, url, true, enabled, phase);
      const result = await submit(who, { params });
      c[who].wallet.wanted.push({ asked: { what: "eth_signTypedData_v4" }, answered: Promise.resolve() });
      return result;
    },
    async intercept(who: Who, page: Page, enabled: boolean, route: Route) {
      const request = route.request(), method = request.method(), url = new URL(request.url());
      const write = url.pathname === relayPath || (url.pathname === tradePath && method !== "GET");
      if (!write && url.origin !== sites) return false;
      if (!write) {
        check(tradeRead(sites, method, url, credits));
        return false;
      }
      check(!request.redirectedFrom());
      const path = tradeSource(id, sites, collection, who, page.url(), request.frame() === page.mainFrame(), enabled, phase);
      const input = tradeRequest(sites, path, method, request.url(), await request.headersArray(), request.postDataBuffer());
      const reply = await submit(who, input);
      check(typeof reply === "object");
      if (path === relayPath) {
        const hash = gate.relay.at(-1)?.hash;
        check(hash && reply.txHash === hash);
        c[who].relay.push({ hash, status: 200 });
        c[who].relayed.push(Promise.resolve(hash));
      }
      phase++;
      await route.fulfill({ status: path === tradePath ? 201 : 200, json: reply });
      return true;
    },
    async run(a: Window, b: Window, progress: (n: number) => void) {
      const ca = readFileSync(store.root + "/cert");
      for (const net of ["amoy", "sepolia"] as const) await throughSite(sites, port, ca, net);
      c = Object.freeze({ sites, gas: true, a: person("a", a), b: person("b", b), chain, known: new Set<string>(),
        price: "1", topup: credits ? creditTopup : "0", item: Object.freeze({ contract: collection, itemId: "0" }) });
      const previous = getCACertificates(), original = globalThis.fetch;
      setDefaultCACertificates([ca]);
      globalThis.fetch = guardedReads(sites, port, stop, credits ? c[buyer].address : undefined);
      try {
        const scenario = scenarioFor(id);
        const steps = stepsFor(id, c);
        const create = steps.find(s => s.part === "given" && s.asks);
        const act = steps.find(s => s.part === "when");
        check(act && (!create || steps.indexOf(create) < steps.indexOf(act)) && !create !== tradeCases[id].permitted);
        if (id === "UC-18a") steps.splice(steps.indexOf(act), 0, {
          actor: "A", part: "given", name: "A sees Bid Received in the bell",
          async run(s) {
            const [bid] = await notices("open");
            check(c.known.has(bid.id));
            await watchBell(c.a, bid, s);
          },
        });
        if (id === "UC-11b") steps.push({ actor: "B", part: "then", name: "B's bell is empty", async run(s) {
          check(!(await opensBell(c, c.b, s)).length);
          await panelOf(c.b).getByRole("heading", { name: "No Notifications Yet" }).waitFor({ timeout: 10_000 });
        } });
        const quiet = nothingElse(c);
        steps.push(quiet);
        const login = (x: Person, w: Window): Step => ({
          name: x.name + " signs in with a fresh local wallet", actor: x.name, part: "given",
          async run(s) {
            await signIn(x, sites, 5000, s);
            check(w.signer.signed() && !(await inbox(x.key, sites)).length);
          },
        });
        const logins = [login(c.a, a), login(c.b, b)];
        steps.unshift(...logins);
        const report = tradeReport(id, revision, c, scenario.title, steps, evidence);
        for (const [index, step] of steps.entries()) {
          progress(index + 1);
          await store.verify();
          const signing = step === create || step === act;
          await report.record(step, async s => {
            if (signing) {
              check(phase === Number(!!create && step === act));
              (step.actor === "A" ? a : b).enable(true);
            }
            try { await step.run(signing ? { ...s, shot: async (what, settle) => { await s.shot(what, settle); pressed = Date.now(); } } : s); }
            finally { a.enable(false); b.enable(false); }
            if (step === create) {
              check(phase === 1);
              s.note(storedNote);
            }
            if (step === act) {
              check(phase === planned);
              gate.complete();
              s.note(actNote(id));
            }
            if (step === quiet) {
              await notices(end);
              await gate.verifyTrade();
              check(c.known.size === Number(offer) + Number(end === "sold") + Number(offer && end === "sold"));
            }
          }, logins.includes(step));
        }
        await gate.reported();
        await a.context.close();
        await b.context.close();
        console.log("Mined local call", gate.complete(true));
        report.finish();
      } finally {
        globalThis.fetch = original;
        setDefaultCACertificates(previous);
      }
    },
  };
}

const storedNote = "The Shop stored one signed trade. It went from unknown to open after one simulated block and forced index publication.";
function actNote(id: TradeId) {
  const { end, permitted } = tradeCases[id];
  if (end === "sold") return "The local relay paid for one mined acceptance. After forced index publication the trade was sold. B paid 1 MANA and now owns the token.";
  if (end === "given") return "The local relay paid for one mined transfer. After forced index publication B owns the token. No MANA moved.";
  if (end === "bought") return "The local relay paid for one mined purchase. After forced index publication A owns one new copy of each item. A paid 2 MANA.";
  if (end === "credited") return "The local relay paid for one mined purchase with Credits. After forced index publication A owns one new copy of each item. " +
    "The Credits contract paid 1 MANA for each, and A paid no MANA. A paid 3 Credits for each item, rounded up.";
  if (end === "revoked") return "The local relay paid for three mined calls, one for each permission that A had given. A has none left. No MANA or token moved.";
  if (end === "cancelled") return "The local relay paid for one mined cancellation. After forced index publication the trade was cancelled. No MANA or token moved.";
  if (!permitted) return "The local relay paid for one mined permission. Then the Shop stored one signed trade, open after forced index publication. No MANA or token moved.";
  return "The local relay paid for one mined cancellation of the first trade. The second one, for 1.5 MANA, was open after forced index publication.";
}
// What the report calls the person that the plan names as the seller, and the other one. Only a stored trade has a seller.
const roles: Record<typeof tradeCases[TradeId]["end"], [string, string]> = {
  open: ["seller", "buyer"], sold: ["seller", "buyer"], cancelled: ["seller", "buyer"],
  given: ["sender", "receiver"], bought: ["other account", "buyer"], credited: ["other account", "buyer"], revoked: ["holder", "other account"],
};
function scopeOf(id: TradeId) {
  const { seller, buyer, permitted, end } = tradeCases[id];
  if (sellsItem(id)) return "Simulated on local forks with disposable accounts and the Marketplace switch on. Setup made one collection of A's with one item, " +
    "gave nobody permission to sell it, and gave neither person any MANA. The case's last step, which takes that permission away again, is left out.";
  if (end === "bought") return "Simulated on local forks with disposable accounts and the Marketplace switch on. Setup made two items, " +
    "funded " + buyer.toUpperCase() + " with 2 MANA and let the Collection Store spend it.";
  if (end === "credited") return "Simulated on local forks with disposable accounts and the Marketplace switch on. Setup made " + (itemsOf(id) === 2 ? "two items" : "one item") +
    ", gave A no MANA and no permission, and let this run's own key sign Credits on the fork. The local mock card gives A " + creditTopup + " Credits.";
  return "Simulated on local forks with disposable accounts and the Marketplace switch on. Setup issued one token to " + seller.toUpperCase() +
    ", funded " + buyer.toUpperCase() + " with 1 MANA and enabled " + (end === "revoked" ? "A's three permissions." : permitted ? "both permissions." : "no permission.");
}
/** What UC-21a says when a permission was off but its row still showed as on. Its own words name the rows, so the report has a fixed one. */
const staleNote = "A permission that was already off stayed on the page as on until a reload.";
const limits = "Index publication is forced. Royalty, transfer and rental notifications are outside this run.";

export function tradeReport(id: TradeId, commit: string, c: Context, title: string, steps: Step[], evidence: TradeEvidence) {
  const scope = scopeOf(id), fixed = new Set([storedNote, actNote(id)]);
  const folder = join(mkdtempSync(join(tmpdir(), "shop-trades-")), "local", id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  console.log("Private local report in", folder);
  console.log(limits);
  const run: RunRecord = {
    uc: id, title, scenario: id, site: "local", commit, note: scope + " " + limits,
    planned: steps.map(({ name, part }) => ({ name, part })), steps: [],
    startedAt: new Date().toISOString(), endedAt: null,
    windows: [c.a, c.b].map(x => ({ name: x.name, role: (sellsItem(id) ? ["creator", "other account"] : roles[tradeCases[id].end])[x === c[tradeCases[id].seller] ? 0 : 1], address: "" })),
  };
  function save() {
    run.note = scope + " " + limits + " Polygon MANA balance reads answered locally with an error ×" + evidence.answered +
      ". Public Ethereum node requests sent to the local fork ×" + evidence.ethereum + ".";
    saveRecord(join(folder, "run.json"), run);
    writeFileSync(join(folder, "index.html"), renderReport(run), { mode: 0o600 });
  }
  let count = 0;
  return {
    folder,
    finish() {
      check(run.steps.reduce((sum, x) => sum + x.permissions, 0) === Number(asksPermission(id)));
      run.endedAt = new Date().toISOString();
      save();
    },
    async record(step: Step, perform: (s: StepTools) => Promise<void>, signingIn = false) {
      const { name, actor } = step;
      console.log(name);
      const row: StepRecord = { name, actor, at: Date.now(), ms: 0, permissions: 0, waits: [], notes: [scope],
        tx: [], shots: [], ok: false };
      run.steps.push(row);
      save();
      const current = actor === "B" ? c.b : c.a;
      let stopped = false;
      function missed(note: string) { row.notes.push(note); save(); }
      async function capture(x: Person, when: "before" | "stop" | "step" = "step") {
        const png = await localPicture(x.page, c.sites, false, signingIn && when !== "step" ? missed : undefined,
          when === "stop" ? 1500 : undefined);
        if (when === "before") check(!stopped);
        if (!png) return;
        const file = String(++count).padStart(3, "0") + "-" + x.name + ".png";
        writeFileSync(join(folder, file), png, { mode: 0o600, flag: "wx" });
        row.shots.push({ window: x.name, file });
        if (signingIn || stopped) save();
      }
      const refuse = (): never => { throw Error("Unexpected payment or permission"); };
      evidence.onStop = async () => {
        stopped = true;
        await capture(current, "stop");
      };
      let dialog = "";
      try {
        try {
          await perform({
            shot: () => capture(current),
            async screen() {
              const shown = await current.page.locator('[role="dialog"]').first().innerText({ timeout: 200 }).catch(() => "");
              if (shown && shown !== dialog) { dialog = shown; await capture(current); }
            },
            note(message) {
              // Only local, fixed descriptions enter the report.
              if (fixed.has(message)) row.notes.push(message);
              else if (tradeCases[id].end === "revoked" && message.startsWith(untilReload)) row.notes.push(staleNote);
            },
            async wait(_what, probe, ms) {
              const end = Date.now() + ms;
              do {
                const value = await probe();
                if (value !== undefined) return value;
                await sleep(250);
              } while (Date.now() < end);
              throw Error("Local observation timed out");
            },
            permission() {
              // Only a case that starts without its permission asks for one, and once.
              if (!asksPermission(id) || run.steps.some(x => x.permissions)) refuse();
              row.permissions++;
            },
            permissions: () => row.permissions, dispatched: refuse, sent: refuse,
            ...(signingIn && loginPictures(() => capture(current, "before"))),
          });
          if (signingIn && !stopped) await capture(current);
        } finally {
          if (!signingIn) for (const x of [current, current === c.a ? c.b : c.a])
            if (!stopped && x.page.url() !== "about:blank") await capture(x);
        }
        check(!stopped && row.shots.length);
        row.ok = true;
      } catch (error) {
        row.error = "The local check failed at " + name;
        if (error instanceof Error) console.error("Local check", error.stack?.match(/[\w-]+\.mts:\d+:\d+/g)?.slice(0, 4));
        throw error;
      } finally {
        delete evidence.onStop;
        row.ms = Date.now() - row.at;
        save();
      }
    },
  };
}
