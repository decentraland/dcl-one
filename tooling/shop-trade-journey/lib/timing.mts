// Optional observations of a real wallet case. No extra transaction or signature is requested.
import type { Locator, Page, Response } from "playwright-core";
import { erc721Abi, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { buyingProbes, buyingTabs } from "./buying-tab.mts";
import { emptyVisit, freshBuyer, purchaseReceipt, visit } from "./fresh-visitor.mts";
import { sentFromNow } from "./actor.mts";
import { loopbackAnvil } from "./funding.mts";
import { elapsed, measureMoments, receiptSeen, watchEnded, type Measurement, type Operation, type Probe } from "./moments.mts";
import { SEPOLIA } from "./places.mts";
import type { RunRecord } from "./report.mts";
import type { Context, Person, Step } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import { closeObserver, success, views } from "./timing-views.mts";

type Window = { start(at: number): void; stepEnded(): void; finish(): Promise<void> };
const ready = new WeakMap<Page, Window>();
const attached = new WeakSet<Page>();
const records = new WeakMap<Context, { report: RunRecord; local: boolean; previous?: Window; visitor?: Promise<void>; deadline?: number; saveVisitor?: () => void }>();
export function measureRun(c: Context, report: RunRecord, enabled: boolean, local: boolean) {
  report.measuring = enabled && c.gas && !c.a.mail && !c.b.mail;
  const fresh = freshBuyer(report.scenario, "buy");
  const settles = !fresh && c.gas && c.chain?.chain.id === SEPOLIA.chain.id;
  if ((fresh || settles) && c.b?.page) buyingTabs.set(c.b.page, { measure: fresh && !!report.measuring, settles });
  if (!report.measuring) return;
  report.measurements = [];
  records.set(c, { report, local });
}

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.catch(() => undefined), new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), ms); })]);
  } finally { clearTimeout(timer); }
}

export function endsWatch(step: Partial<Pick<Step, "asks" | "stops" | "always" | "part">>) {
  return !!(step.always || step.part === "after" || step.stops || step.asks?.length);
}

export function endActingStep(c: Context) {
  records.get(c)?.previous?.stepEnded();
}

/** Wait only after the case, its other observers and the recorded case time have finished. */
export async function finishVisitor(c: Context) {
  const state = records.get(c);
  if (!state?.visitor) return false;
  await bounded(state.visitor, Math.max(1, state.deadline! - Date.now() + 1000));
  state.saveVisitor?.();
  return true;
}

export async function finishMeasurements(c: Context) {
  const state = records.get(c);
  if (!state?.previous) return;
  const previous = state.previous;
  delete state.previous;
  await bounded(previous.finish(), 36_000);
}

// The timestamp belongs to the trusted click, after Playwright's actionability wait.
export async function press(button: Locator) {
  const page = button.page?.();
  if (ready.has(page)) {
    await button.evaluate(element => {
      element.addEventListener("click", event => {
        if (event.isTrusted) {
          const signal = (window as unknown as { __shopPress?: (at: number) => Promise<void> }).__shopPress;
          void signal?.(Date.now()).catch(() => {});
        }
      }, { once: true, capture: true, passive: true });
    }, undefined, { timeout: 1000 }).catch(() => {});
  }
  await button.click();
}

export async function prepare(c: Context, operation: Operation, actor: Person, token: Token, price?: string) {
  const state = records.get(c);
  if (!state || !actor?.page || !token) return;
  await finishMeasurements(c);
  const { report, local } = state;
  const other = actor === c.a ? c.b : c.a;
  const page = actor.page;
  const tabs = new Set<Page>();
  let stopped = false, actingDone = false, complete = false;
  let finishing: Promise<void> | undefined;
  const cleanup = async () => {
    stopped = true;
    ready.delete(page);
    await Promise.all([...tabs].map(closeObserver));
  };
  try {
    if (!attached.has(page)) {
      await page.exposeBinding("__shopPress", (source, at: number) => {
        if (source.frame === page.mainFrame() && Number.isSafeInteger(at) && Math.abs(Date.now() - at) < 10_000)
          ready.get(page)?.start(at);
      });
      attached.add(page);
    }
    const now = await views({ operation, token, actor, other, price }, c.sites, tabs, () => stopped);
    await bounded(page.bringToFront(), 1000);
    await Promise.all(now.map(async probe => {
      if (probe.page) probe.visibility = await bounded(probe.page.evaluate(() => document.visibilityState), 450);
    }));
    const fresh = freshBuyer(report.scenario, operation);
    const tokenPage = fresh && now.find(p => p.how === actor.name + " token")?.page;
    // The receipt notice can precede what its owner can do. Keep the original action timing independent.
    const arrival: Probe[] = tokenPage ? [{
      name: "purchase visible", how: actor.name + " token notice or owner controls", page: tokenPage,
      visibility: now.find(p => p.page === tokenPage)?.visibility,
      read: () => tokenPage.locator('[data-testid="token-bought"]:visible, [data-testid="owner-resell"]:visible, [data-testid="land-owner-actions"]:visible').first().isVisible(),
    }] : [];
    const buying = fresh ? buyingProbes(page, "/shop/token/" + token.contract.toLowerCase() + "/" + token.tokenId, report.scenario === "UC-25a") : [];
    if (fresh) for (const p of [...now, ...arrival]) {
      if (p.how.startsWith(actor.name + " ")) p.how = "another tab of " + actor.name + " · " + p.how.slice(actor.name.length + 1);
    }
    const probes: Probe[] = [success(page, operation), ...now, ...arrival, ...buying].map(probe => ({
      ...probe,
      read: () => bounded(probe.read(), 450),
    }));
    const receipts: { hash: string; at: number }[] = [];
    const wallet = actor.wallet;
    const pending = new Set<Promise<void>>();
    let transfer: typeof wallet.observeTransfer;
    const response = (r: Response) => {
      if (r.request().method() !== "POST" || !r.ok()) return;
      const request = r.request().postData();
      if (!request?.includes("eth_getTransactionReceipt")) return;
      const work = r.json().then(data => {
        for (const reply of Array.isArray(data) ? data : [data]) {
          const value = reply?.result;
          if (value?.blockHash && typeof value.transactionHash === "string") {
            const at = Date.now();
            receipts.push({ hash: value.transactionHash, at });
            transfer?.(value.transactionHash, at, value);
          }
        }
      }).catch(() => {});
      pending.add(work);
      void work.finally(() => pending.delete(work));
    };
    let end: (() => Promise<void>) | undefined;
    const watch: Window = {
      start(press) {
        if (end || stopped || actingDone) return;
        const sent = sentFromNow(actor);
        const first = wallet.wanted.length;
        wallet.observedReceipts = receipts;
        page.on("response", response);
        const measurement: Measurement = {
          operation, network: c.chain.chain.id === SEPOLIA.chain.id ? "Sepolia" : "Amoy",
          environment: local ? "local" : "DEV", siteCommit: report.commit, instantBlocks: null,
          date: new Date(press).toISOString(), press, blockTime: null, receipt: null, signingMs: 0, moments: [],
        };
        report.measurements!.push(measurement);
        if (fresh) {
          const browser = actor.context.browser();
          transfer = (hash, at, receipt) => {
            if (!browser || state.visitor || !sent().some(h => h.toLowerCase() === hash.toLowerCase()) ||
                !purchaseReceipt(receipt, token, actor.address)) return;
            state.deadline = at + 360_000;
            const result = emptyVisit();
            state.saveVisitor = () => { measurement.visitor = { ...result }; };
            state.visitor = visit(browser, c.sites, token, actor.address, at, result).then(() => {}, () => {
              result.lastWrong ??= "visitor unavailable";
            });
          };
          wallet.observeTransfer = transfer;
        }
        const values = measureMoments(probes, p => watchEnded(measurement.network, Date.now() - press, stopped, !!p.acting && actingDone));
        void values.then(() => {
          complete = true;
          if (actingDone) void watch.finish();
        });
        end = async () => {
          page.off("response", response);
          delete wallet.observedReceipts;
          if (fresh) delete wallet.observeTransfer;
          const until = Date.now();
          const signing = wallet.wanted.slice(first).flatMap(w => w.intervals ?? []);
          measurement.signingMs = until - press - elapsed(press, until, signing)!;
          await bounded(Promise.all([...pending]), 500);
          // A pure off-chain listing or bid has no settlement receipt. Never substitute its approval.
          const hashes = operation === "sell" || operation === "offer" ? [] : sent();
          const chainInfo = metadata(c, measurement, hashes, token, receipts);
          const seen = await values;
          await chainInfo;
          measurement.moments = (seen ?? []).map(moment => ({
            ...moment,
            notSeenByMs: moment.at === null || moment.reloaded ? elapsed(press, moment.lastMissingAt, signing) : null,
            fromPressMs: elapsed(press, moment.at, signing),
            fromReceiptMs: elapsed(measurement.receipt, moment.at, signing),
          }));
        };
      },
      stepEnded() {
        actingDone = true;
        ready.delete(page);
        if (!end || complete) void watch.finish();
      },
      finish() {
        stopped = true;
        return finishing ??= (async () => {
          try { await end?.(); } finally { await cleanup(); }
        })().catch(() => {});
      },
    };
    state.previous = watch;
    ready.set(page, watch);
  } catch { await cleanup().catch(() => {}); }
}

export function settlement(operation: Operation, token: Token, receipt: TransactionReceipt) {
  if (receipt.status !== "success") return false;
  if (!["buy", "accept", "transfer"].includes(operation)) return true;
  return parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: receipt.logs.filter(l => l.address.toLowerCase() === token.contract.toLowerCase()) })
    .some(e => e.args.tokenId === BigInt(token.tokenId));
}

async function metadata(c: Context, record: Measurement, hashes: Hex[], token: Token, events: { hash: string; at: number }[]) {
  const { chain } = c;
  const mode = async () => {
    if (record.environment === "DEV") { record.instantBlocks = false; return; }
    if (await loopbackAnvil(chain, chain.chain.id)) {
      const auto: unknown = await chain.request({ method: "anvil_getAutomine" } as never, { retryCount: 0 });
      if (typeof auto === "boolean") record.instantBlocks = auto;
    }
  };
  const block = async () => {
    const candidates = await Promise.all(hashes.map(hash => chain.getTransactionReceipt({ hash }).catch(() => undefined)));
    const receipt = candidates.findLast((r, i) => !!r && r.transactionHash === hashes[i] && settlement(record.operation, token, r));
    if (!receipt) return;
    record.receipt = receiptSeen(events, receipt.transactionHash);
    const mined = await chain.getBlock({ blockHash: receipt.blockHash });
    record.blockTime = new Date(Number(mined.timestamp) * 1000).toISOString();
  };
  await bounded(Promise.allSettled([mode(), block()]), 4000);
}
