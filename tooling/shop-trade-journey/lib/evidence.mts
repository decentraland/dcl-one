// Records a scenario run: each step's outcome, both windows at its end, its waits and transactions, a video and a
// Playwright trace of each window. The report is rewritten after every step, so a run that dies leaves one.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import type { Hex } from "viem";
import { waitUntil } from "../../../library/async/index.ts";
import { submissions, type Actor } from "./actor.mts";
import { cancelledLocal, duplicatePurchase } from "./listing-states.mts";
import { onlyAt, type Asked } from "./asked.mts";
import { acts, coins, duration, maskAddresses, plainError, renderReport, spendOf, testnetOf, totalGas, type RunRecord, type StepRecord, type Tx } from "./report.mts";
import { onPresses, placeOf, type Box } from "./presses.mts";
import type { Wanted } from "./wallet.mts";

const SHOT_TIMEOUT_MS = 30_000;
const SETTLE_MS = 3_000;
/** A press waits for its picture no longer than this. */
const PRESS_SHOT_MS = 3_000;
/** How many times a page may ask once more while its last request is being answered, before it counts as one that won't stop. */
const MOST_ROUNDS = 10;
/** What a page takes to say that it waits for the wallet. */
const ASKED_MS = 500;
/** What the Shop takes to say that the wallet declined. */
const DECLINED_MS = 1_500;
/** A dialog that keeps rewriting itself fills no report. */
const MOST_SCREENS = 20;
/** For a page's init script: covers each address it writes whole, of a wallet or of the tests' inbox, or that someone types in
 * a field, before it is drawn, and the code of a sign-in, so no picture or video shows one. */
export const COVER_ADDRESSES = `(() => {
  const whole = /[0-9a-fA-F]{128,}|0x(?!0{40})[0-9a-fA-F]{40}(?![0-9a-fA-F])|[^\\s@+]{1,64}[+][^\\s@]{1,200}@[^\\s@]/;
  const field = (node) => node.matches?.("input, textarea") && node.toggleAttribute("data-e2e-address", whole.test(node.value));
  const cover = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (whole.test(node.data)) node.parentElement?.setAttribute("data-e2e-address", "");
    } else {
      field(node);
      node.childNodes.forEach(cover);
    }
  };
  addEventListener("input", (e) => field(e.target), true);
  new MutationObserver((changes) => {
    for (const change of changes) change.type === "characterData" ? cover(change.target) : change.addedNodes.forEach(cover);
  }).observe(document, { childList: true, characterData: true, subtree: true });
  addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "[data-e2e-address],[data-testid^=otp-input]{color:transparent!important;background:#8a8494!important}";
    document.head.append(style);
  });
})()`;

/** Pages shown something that a key signed for real: no trace of them is kept, since it would hold the signature. */
export const untraced = new WeakSet<Page>();

/** Pages that go through a place whose pictures would show what no report may: they are pictured only while this says so. */
export const pictured = new WeakMap<Page, () => boolean | Promise<boolean>>();

/** Keep the Shop's screens, never a trace or a screen showing signed bytes. */
export function purchasePictures(page: Page, site: string) {
  untraced.add(page);
  pictured.set(page, async () => {
    const url = new URL(page.url());
    if (url.origin !== site || !/^\/(shop|auth\/login)(\/|$)/.test(url.pathname)) return false;
    const clear = await Promise.all(page.frames().map(frame => frame.evaluate(() => {
      const signed = /[\da-f]{128,}/i;
      return !!document.body && !signed.test(document.body.innerText) &&
        !Array.from(document.querySelectorAll("input,textarea")).some(field =>
          field.getClientRects().length && signed.test((field as HTMLInputElement).value));
    }).catch(() => false)));
    return clear.length > 0 && clear.every(ok => ok === true);
  });
}

const shopMessages = new Set([
  "It was stopped before anything was sent. Nothing was charged.",
  "The request was cancelled. Nothing was charged.",
  "We couldn't complete the purchase. Nothing was charged.",
  "You already have an offer on this. Nothing else was sent.",
  "We couldn't check this offer. Try again in a moment.",
  "This offer isn't in effect yet. Try again in a few minutes.",
]);

export function shopMessage(text: string) {
  const message = text.replace(/^the Shop said: /, "");
  return shopMessages.has(message) ? message : "email-dialog";
}

export async function safeShopPage(page: Page, site: string) {
  const url = new URL(page.url());
  if (url.origin !== site || !/^\/shop(?:\/|$)/.test(url.pathname)) return false;
  return await page.evaluate(() => {
    const email = /[^\s@]+@[^\s@]+/;
    return !document.querySelector('[data-testid="login-page"], [data-testid="email-input"], [data-testid^="otp-input"], [autocomplete="one-time-code"]') &&
      !email.test(document.body.innerText) && !Array.from(document.querySelectorAll("input,textarea")).some(field =>
        ((field as HTMLInputElement).type === "email" && !!(field as HTMLInputElement).value) || email.test((field as HTMLInputElement).value));
  }) === true;
}

/** The run ends here: a wallet that holds declined what the scenario would have sent. */
export class Held extends Error {}
/** The run ends here too, and nothing failed: the site hasn't got as far as what the step checks. The run is blocked, with this as why. */
export class Waiting extends Error {}
/** What a step expects its wallet to be asked, where a run that sends nothing ends: it throws unless the request is the
 * right one, and says what it was. */
export type Stops = (asked: Asked) => string;
/** A request that may come at its place or not. */
export type Maybe = { maybe: Stops };
/** What a wallet may be asked in a step, and agree to: each of these, once and in this order, or whatever the step sends itself. */
export type Asks = (Stops | Maybe)[] | "any";
/** For "any": whatever binds on the run's testnet. A login binds nothing, and is no part of what a step may ask for. */
const anyAt = (place: Parameters<typeof onlyAt>[0]) => (asked: Asked): void => {
  if (!asked.by) throw new Error(`the wallet was asked ${asked.what}, which this step does not expect`);
  onlyAt(place)(asked);
};
/** Judges a step's requests by `asks`, one by one: `left` is how many of the ones that must come haven't yet. */
export function expecting(asks: (Stops | Maybe)[]): { allows(asked: Asked): void; left(): number } {
  let next = 0;
  let agreed = 0;
  return {
    allows(asked) {
      for (; next < asks.length; next++) {
        const wanted = asks[next]!;
        if (typeof wanted === "function") wanted(asked);
        else {
          try {
            wanted.maybe(asked);
          } catch {
            continue;
          }
        }
        next++;
        agreed++;
        return;
      }
      throw new Error(`the wallet was asked ${asked.what}, which this step does not expect${agreed ? ` after ${agreed === 1 ? "the one before" : `the ${agreed} before`}` : ""}`);
    },
    left: () => asks.slice(next).filter((a) => typeof a === "function").length,
  };
}

/** The open dialog of a page, or a page that only says to wait: its words, and all that tells one screen from the next. */
export type Screen = { words: string[]; state: string } | null;
const screenOf = (page: Page): Promise<Screen> =>
  page.evaluate(() => {
    const dialog = [...document.querySelectorAll<HTMLElement>("dialog[open], [role=dialog]")].filter((d) => d.checkVisibility()).at(-1);
    const at = dialog ?? document.body;
    const words = at.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!words.length || (!dialog && words.length > 2)) return null;
    const controls = [...at.querySelectorAll<HTMLButtonElement>("button")].map((b) => `${b.innerText} ${b.disabled || b.getAttribute("aria-busy") === "true"}`);
    // A count that runs is no new screen.
    return { words, state: JSON.stringify([words, controls]).replace(/\d+/g, "#") };
  });
/** A screen told by the first of its words that the one before did not have. */
export function toldFrom(before: Screen, now: NonNullable<Screen>): string {
  const fresh = now.words.find((w) => !before?.words.includes(w));
  return fresh ? `“${fresh.length > 90 ? `${fresh.slice(0, 90)}…` : fresh}”` : "the dialog, at work";
}

/** `2026-12-28-1530-resale-mana`, in local time. */
export function runFolder(scenario: string, at: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}-${scenario}`;
}

/** Makes `wanted`, or the first of `wanted-2`, `wanted-3`… that is free: a run never writes over another's evidence. */
export function newFolder(wanted: string): string {
  mkdirSync(dirname(wanted), { recursive: true });
  for (let n = 1; ; n++) {
    const dir = n === 1 ? wanted : `${wanted}-${n}`;
    try {
      mkdirSync(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/** Fills in what each transaction cost, for the ones already mined. */
export type ReadFees = (txs: Tx[]) => Promise<void>;

/** What a step's failure does: it ends the run, or the run goes on, failed; a side check's is only shown. */
export type OnFailure = "ends" | "goes on" | "aside";

export type StepTools = {
  /** Polls `probe` until it answers, and records how long that took. */
  wait<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T>;
  /** The acting window as it is now. At the step's end, both are pictured. */
  /** `wrong`: what shouldn't be there, brought into view and marked. */
  shot(caption: string, settle?: boolean, wrong?: Locator): Promise<void>;
  /** The acting window, if its dialog moved to another screen: called while a dialog is followed. `awaited`: what the
   * step waits for, which it pictures itself. */
  screen(awaited?: Locator): Promise<void>;
  note(text: string): void;
  dispatched(hash: Hex, by: string): () => void;
  sent(hash: Hex, by: string): void;
  /** The Shop asked the wallet for a permission. */
  permission(): void;
  /** How many it asked for in this step. */
  permissions(): number;
};

export function saveRecord(file: string, value: unknown) {
  const next = file + ".tmp";
  writeFileSync(next, `${maskAddresses(JSON.stringify(value, null, 2))}\n`, { mode: 0o600 });
  renameSync(next, file);
}

/** Save synchronously before dispatch. Only a definite refusal may retract the entry. */
export function recordHash(txs: Tx[], hash: Hex, by: string, save: () => void) {
  if (txs.some(t => t.hash.toLowerCase() === hash.toLowerCase())) return () => {};
  const tx = { hash, by };
  txs.push(tx);
  try { save(); }
  catch (error) {
    txs.pop();
    throw error;
  }
  return () => {
    const index = txs.indexOf(tx);
    if (index >= 0) txs.splice(index, 1);
    save();
  };
}

export function appendLate(run: RunRecord, ...reasons: string[]) {
  run.late = [run.late, ...reasons].filter(Boolean).join(" ");
  return run.late;
}

/** The console journey has no scenario steps or report. */
export function recordJourney(file: string, actors: Actor[]) {
  const tx: Tx[] = [];
  let failure: string | undefined;
  const unconfirmed: Tx[] = [];
  const save = () => saveRecord(file, { on: "Amoy", tx, ...(unconfirmed.length ? { unconfirmed } : {}) });
  const check = () => {
    if (failure) throw new Error(failure);
  };
  for (const { name, wallet } of actors) {
    wallet.allows = check;
    wallet.beforePayment = async () => check();
    wallet.onDispatched = (hash, via) => {
      if (via === "wallet") {
        check();
        return recordHash(tx, hash, name, save);
      }
      // Retain a possible submission even when the file is unavailable.
      return recordHash(via === "unconfirmed" ? unconfirmed : tx, hash, "the relay, for " + name, () => {
        if (via === "unconfirmed") {
          const message = "Reconcile the unanswered relay request for " + name + " (" + hash + ") before another payment.";
          failure ??= message;
          console.error(message);
        }
        try { save(); }
        catch {
          const message = "Could not save the relay hash for " + name + ". Reconcile " + hash + " before another payment.";
          failure ??= message;
          console.error(message);
        }
      });
    };
  }
  async function settle(mode: "check" | "report" = "check") {
    const results = await Promise.all(actors.map(a => submissions(a, failure ? 0 : 30_000)));
    if (!failure && results.some(r => r.relay.includes(null))) {
      failure = "Reconcile the unanswered relay request before another payment.";
      console.error(failure);
    }
    if (failure) {
      try { save(); } catch { /* The diagnostic already identifies the payment. */ }
      if (mode === "check") check();
    }
  }
  async function during<T>(run: () => Promise<T>) {
    await settle();
    let value: T;
    try { value = await run(); }
    catch (error) {
      await settle("report");
      throw error;
    }
    await settle();
    return value;
  }
  return {
    tx,
    settle,
    during,
    async cleanupDiscount(end: () => Promise<void>) {
      try { await during(end); }
      catch (error) {
        console.error("The discount may still be live. Check My Store. " + plainError(error).split("\n")[0]);
      }
    },
    expectRelay(a: Actor) {
      const direct = a.wallet.sent.length, before = a.relayed.length;
      return async () => {
        await settle();
        const paid = a.wallet.sent.slice(direct);
        if (paid.length) throw new Error("The wallet paid for the cancellation (" + paid.join(", ") + ")");
        const replies = await Promise.all(a.relayed.slice(before));
        if (replies.length !== 1 || !replies[0] || replies[0] === "none") throw new Error("Expected one relay hash for the cancellation");
      };
    },
  };
}

export function saveRun(dir: string, run: RunRecord) {
  saveRecord(join(dir, "run.json"), run);
  writeFileSync(join(dir, "report.html"), renderReport(run));
}

export class Evidence {
  readonly run: RunRecord;
  readonly dir: string;
  #actors: Actor[] = [];
  #shots = 0;
  /** One picture at a time: the wallet asks while a dialog is being followed. */
  #turn: Promise<unknown> = Promise.resolve();
  /** How many of its wallet's requests the steps have answered for, by window. */
  #judged = new Map<Actor, number>();

  readonly #readFees: ReadFees;
  readonly #maxGas: number;

  /** `dir`: the run's own folder, from newFolder. `maxGas`: the gas, whoever pays it, past which no further step starts. */
  constructor(dir: string, run: RunRecord, readFees: ReadFees, maxGas: number) {
    this.dir = dir;
    this.run = run;
    this.#readFees = readFees;
    this.#maxGas = maxGas;
  }

  async #price(): Promise<void> {
    await this.#readFees(this.run.steps.flatMap((s) => s.tx).filter((t) => t.fee === undefined)).catch(() => {});
  }

  async film(actors: Actor[], stopBatch?: (reason: string) => void): Promise<void> {
    this.#actors = actors;
    if (this.run.emailGuard) for (const a of actors) untraced.add(a.page);
    this.#agreeToNothing();
    for (const a of actors) {
      this.run.windows.find((w) => w.name === a.name)!.filmedFrom = a.filmedFrom;
      a.wallet.onDispatched = (hash, via) => {
        try {
          const step = this.run.steps.at(-1);
          if (!step) throw new Error("No step for the transaction");
          if (via === "unconfirmed") {
            step.notes.push("Unconfirmed transaction named by the relay for " + a.name + " (HTTP 504): " + hash);
            saveRecord(join(this.dir, "run.json"), this.run);
            return () => {};
          }
          return this.#record(step, hash, via === "wallet" ? `${a.name}'s wallet` : `the relay, for ${a.name}`);
        } catch (error) {
          if (via !== "wallet") {
            const reason = appendLate(this.run, "Could not save the relay hash. Reconcile " + hash + " before another paid run.");
            stopBatch?.(reason);
          }
          throw error;
        }
      };
    }
    // No film strip: the video has it, and it is nearly all of a trace's size.
    // A trace is on the disk from its start, so one already known not to be kept is never begun. A page that a step
    // adds to them later has its own dropped at the end.
    await Promise.all(actors.filter((a) => !untraced.has(a.page)).map((a) => a.context.tracing.start({ snapshots: true })));
  }

  save(): void {
    saveRun(this.dir, this.run);
  }

  /** The hash must be recoverable while the caller still waits for the node. */
  #record(step: StepRecord, hash: Hex, by: string) {
    if (this.run.steps.some(s => s.tx.some(t => t.hash.toLowerCase() === hash.toLowerCase()))) return () => {};
    return recordHash(step.tx, hash, by, () => saveRecord(join(this.dir, "run.json"), this.run));
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work);
    this.#turn = done.catch(() => {});
    return done;
  }

  /** Outside a step, no wallet agrees to anything. */
  #agreeToNothing(): void {
    for (const a of this.#actors) a.wallet.allows = expecting([]).allows;
  }

  /** What the wallets were asked, and no step has answered for yet. */
  #news(): { a: Actor; w: Wanted }[] {
    return this.#actors.flatMap((a) => a.wallet.wanted.slice(this.#judged.get(a) ?? 0).map((w) => ({ a, w })));
  }

  /** The same, once each has its answer, and every picture on the way is taken. `quiet`: whether the pages stopped asking. */
  async #settled(): Promise<{ news: { a: Actor; w: Wanted }[]; quiet: boolean }> {
    let news = this.#news();
    for (let round = 0; round < MOST_ROUNDS; round++) {
      await Promise.all(news.map(({ w }) => w.answered));
      await this.#turn;
      const now = this.#news();
      if (now.length === news.length) return { news, quiet: true };
      news = now;
    }
    return { news, quiet: false };
  }

  /** `settle`: a page that has just moved on gets a moment to draw what it loads, and no more than that. */
  async #capture(record: StepRecord, actors: Actor[], caption?: string, settle = true, mark: { press?: Box; wrong?: Box } = {}, late = () => false): Promise<void> {
    if (settle) await Promise.all(actors.map((a) => a.page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => {})));
    const n = String(++this.#shots).padStart(2, "0");
    const shots = await Promise.all(
      actors.map(async (a) => {
        const file = `${n}-${a.name}.png`;
        try {
          const may = async () => (await pictured.get(a.page)?.() ?? true) && (!this.run.emailGuard || await safeShopPage(a.page, this.run.site));
          const allowed = await may();
          // A press leaves no note: the picture at the step's end says it once.
          if (!allowed && mark.press) return null;
          const picture = allowed && (await a.page.screenshot({ timeout: mark.press ? PRESS_SHOT_MS : SHOT_TIMEOUT_MS }));
          // It may have moved on meanwhile, so nothing is written before this.
          if (!picture || !await may() || late()) {
            if (mark.press) return null;
            record.notes.push(`No picture of ${a.name}'s window: it is at a page that shows a private address`);
            return null;
          }
          writeFileSync(join(this.dir, file), picture);
          return { window: a.name, file, ...(caption ? { caption } : {}), ...mark };
        } catch (e) {
          if (mark.press) return null;
          record.notes.push(this.run.emailGuard ? "email-picture-unavailable" : `No picture of ${a.name}'s window: ${(e as Error).message.split("\n")[0]}`);
          return null;
        }
      }),
    );
    record.shots.push(...shots.filter((s) => s !== null));
  }

  async step(name: string, actor: string, run: (tools: StepTools) => Promise<string | void>, onFailure: OnFailure = "ends", stops?: Stops, asks: Asks = stops ? [stops] : []): Promise<void> {
    if (this.run.planned[this.run.steps.length]?.name !== name) throw new Error(`“${name}” is not the next planned step`);
    const record: StepRecord = { name, actor, at: Date.now(), permissions: 0, ok: false, ms: 0, waits: [], notes: [], tx: [], shots: [], ...(onFailure === "aside" ? { aside: true } : {}) };
    this.run.steps.push(record);
    const before = this.#actors.map((a) => ({ a, sent: a.wallet.sent.length, relay: a.relay.length, cut: a.cut.length }));
    // One given before is for no purchase of this step.
    for (const a of this.#actors) a.wallet.credits = [];
    // The page asked for these by itself, before anything that this step does.
    const early = new Set(this.#news().map(({ w }) => w));
    const cleans = this.run.planned[this.run.steps.length - 1]!.part === "after";
    // What a run cleans up is the harness's own work: a page that asks for something meanwhile fails the step, and doesn't stop it.
    const held = () => (cleans ? undefined : this.#news().find(({ w }) => w.declined)?.a);
    const goOn = () => {
      const stopped = !cleans && this.#actors.find(a => a.cut.length);
      if (stopped) throw new Error(`${stopped.name}'s page tried to send to ${stopped.cut[0]}, which this run cut off`);
      if (held()) throw new Held("the wallet declined");
    };
    const named = this.#actors.filter((a) => acts(record, a.name));
    const acting = named.length ? named : this.#actors;
    const expected = expecting(asks === "any" ? [] : asks);
    // A step of the harness's own has no page that should ask for anything.
    for (const a of this.#actors) a.wallet.allows = asks === "any" ? (named.includes(a) ? anyAt(testnetOf(this.run)) : expecting([]).allows) : acting.includes(a) ? expected.allows : expecting([]).allows;
    let capturing = 0;
    // The pictures taken on the way are not the step's own time.
    const timed = (work: () => Promise<void>) =>
      this.#inTurn(async () => {
        const from = Date.now();
        await work().finally(() => (capturing += Date.now() - from));
      });
    const seen = new Map(acting.map((a) => [a, { last: null as Screen, taken: [] as string[] }]));
    /** What a window's picture just showed. */
    const saw = (a: Actor, now: Screen) => {
      const s = seen.get(a);
      if (!s || !now) return;
      s.last = now;
      s.taken.push(now.state);
    };
    const lookAt = (a: Actor) => screenOf(a.page).catch(() => null);
    const looked = async (actors: Actor[]) => void (await Promise.all(actors.map(async (a) => saw(a, await lookAt(a)))));
    for (const a of this.#actors) {
      // The test wallet has no window of its own: it answers only once the page that waits for it is pictured.
      a.wallet.onAsked = (what) =>
        timed(async () => {
          await a.page.waitForTimeout(ASKED_MS);
          await this.#capture(record, [a], this.run.emailGuard ? "the wallet request" : `the wallet is asked ${what}`, false);
          await looked([a]);
        }).catch(() => {});
    }
    const tools: StepTools = {
      wait: async (what, probe, timeoutMs) => {
        const from = Date.now();
        try {
          return await waitUntil(() => (goOn(), probe()), { timeoutMs, initialDelayMs: 1000, maxDelayMs: 5000, description: what });
        } finally {
          record.waits.push({ what, ms: Date.now() - from });
        }
      },
      shot: (caption, settle = true, wrong) =>
        timed(async () => {
          const place = wrong && await placeOf(wrong.first(), 1_000).catch(() => undefined);
          const at = acting.find((a) => a.page === wrong?.page());
          if (place && at) await this.#capture(record, [at], caption, false, { wrong: place });
          else await this.#capture(record, acting, caption, settle);
          await looked(acting);
        }),
      screen: (awaited) =>
        this.#inTurn(async () => {
          const holder = held();
          if (holder) await holder.page.waitForTimeout(DECLINED_MS);
          goOn();
          for (const a of acting) {
            const { last, taken } = seen.get(a)!;
            const now = await lookAt(a);
            // A wait that comes back after another screen is pictured again, once: two that alternate are not.
            if (!now || now.state === last?.state || taken.length >= MOST_SCREENS || taken.filter((s) => s === now.state).length > 1) continue;
            if (await awaited?.first().isVisible()) return;
            const from = Date.now();
            const had = record.shots.length;
            await this.#capture(record, [a], this.run.emailGuard ? shopMessage(now.words.join(" ")) : toldFrom(last, now), false);
            // One that was already gone when its picture was taken can show either: it is no screen's picture.
            if ((await lookAt(a))?.state === now.state) saw(a, now);
            else record.shots.length = had;
            capturing += Date.now() - from;
          }
        }),
      note: (text) => void record.notes.push(text),
      dispatched: (hash, by) => this.#record(record, hash, by),
      sent: (hash, by) => void this.#record(record, hash, by),
      permission: () => void record.permissions++,
      permissions: () => record.permissions,
    };
    // A run that measures the Shop's times presses without a picture first.
    const unmark = this.run.measuring ? [] : this.#actors.map((a) => onPresses(a.page, (press, late) => timed(async () => { if (!late()) await this.#capture(record, [a], "before the press", false, { press }, late); })));
    const started = Date.now();
    let failure: unknown;
    try {
      const spent = totalGas(spendOf(this.run, []));
      // What was left open costs more later than its cancelling does now.
      if (spent > this.#maxGas && !cleans) throw new Error(`stopped before this step: the run already spent ${coins(spent, testnetOf(this.run))} on gas, over its limit of ${this.#maxGas}`);
      record.detail = (await run(tools)) ?? undefined;
      record.ok = true;
    } catch (e) {
      failure = e;
      record.error = this.run.emailGuard && !(e instanceof Waiting) ? shopMessage(plainError(e)) : plainError(e);
      if (e instanceof Waiting) record.aside = true;
    }
    for (const stop of unmark) stop();
    // What a page asks for until the last picture is taken is still this step's.
    await this.#settled();
    await timed(() => this.#capture(record, this.#actors));
    const { news, quiet } = await this.#settled();
    this.#agreeToNothing();
    for (const a of this.#actors) {
      this.#judged.set(a, (this.#judged.get(a) ?? 0) + news.filter((n) => n.a === a).length);
      delete a.wallet.onAsked;
      delete a.wallet.refuses;
    }
    const declined = news.filter(({ w }) => w.declined);
    const cut = before.flatMap(({ a, cut }) => a.cut.slice(cut));
    // A side check is let off its own failure, and not what a page asked for or sent meanwhile.
    if (cut.length || !quiet || declined.length) delete record.aside;
    const fails = (why: string) => {
      record.ok = false;
      record.error = why;
      failure = new Error(why);
    };
    if (cut.includes(duplicatePurchase)) fails(duplicatePurchase);
    else if (cut.length && cancelledLocal(this.run.scenario)) {
      record.aside = true;
      record.ok = false;
      record.error = "Repeat the isolated run. " + cut.join(". ");
      failure = new Waiting(record.error);
    } else if (cut.length) fails(`the page tried to send to ${cut.join(" and ")}, which this run cut off`);
    else if (!quiet) fails(`the page asked the wallet ${news.length} times and didn't stop, the last one ${news.at(-1)!.w.asked.what}`);
    else if (declined.length) {
      if (record.error && !(failure instanceof Held)) record.notes.push(`Once the wallet declined: ${record.error}`);
      delete record.error;
      record.ok = false;
      try {
        const said = declined.map(({ a, w }) => {
          const { asked, why } = w;
          if (early.has(w)) throw new Error(`the wallet was asked ${w.asked.what} between two steps, where none expects it`);
          if (why) throw new Error(why);
          if (!stops || !acting.includes(a)) throw new Error(`the wallet was asked ${asked.what}, which this step does not expect`);
          return stops(asked);
        });
        // One is where the step stops. Another has to be another of the things that it takes, and not the same again.
        if (declined.length > 1) for (const { w } of declined) expected.allows(w.asked);
        record.detail = said[0]!;
        record.stopped = true;
        failure = new Held(record.detail);
      } catch (e) {
        fails(plainError(e));
      }
    } else if (stops && record.ok && acting.some((a) => a.wallet.holds)) fails("the wallet was never asked to sign or send anything");
    else if (record.ok && expected.left()) fails(`the wallet wasn't asked for ${expected.left()} of the ${(asks as unknown[]).filter((a) => typeof a === "function").length} things that this step takes`);
    if (this.run.emailGuard) {
      if (record.error && !(failure instanceof Waiting) && !shopMessages.has(record.error)) {
        record.error = cut.length ? "email-request-refused" : "email-step-failed";
      }
      if (record.detail) record.detail = maskAddresses(record.detail);
      record.notes = record.notes.map(maskAddresses);
    }
    if (failure instanceof Waiting && record.aside) this.run.blocked ??= record.error!;
    record.ms = Date.now() - started - capturing;
    for (const { a, sent, relay } of before) {
      for (const hash of a.wallet.sent.slice(sent)) this.#record(record, hash, `${a.name}'s wallet`);
      for (const r of a.relay.slice(relay)) {
        if (r.hash) this.#record(record, r.hash, `the relay, for ${a.name}`);
        else if (!r.notSent) record.notes.push(`The relay answered ${r.status} for ${a.name}. Whether it sent the transaction is unknown.`);
        else record.notes.push(`The relay sent nothing for ${a.name} and answered ${r.status}${!this.run.emailGuard && r.message ? `: ${r.message}` : ""}`);
      }
    }
    await this.#price();
    this.save();
    console.log(`${this.run.uc} • ${name} … ${record.ok ? "ok" : record.stopped ? "stopped before sending" : record.aside ? "side check failed" : "FAILED"} (${duration(record.ms)})${record.detail ? ` ${maskAddresses(record.detail)}` : ""}${record.error ? `\n  ${maskAddresses(record.error.split("\n")[0]!)}` : ""}`);
    if (failure && (onFailure === "ends" || record.stopped || failure instanceof Waiting)) throw failure;
  }

  /** Makes the planned step called `name` the next one: what a run that broke still has to clean up. */
  goTo(name: string): void {
    const { planned, steps } = this.run;
    const at = planned.findIndex((p, n) => n >= steps.length && p.name === name);
    if (at < 0) throw new Error(`“${name}” is not planned`);
    planned.splice(steps.length, 0, ...planned.splice(at, 1));
  }

  /** Runs what a run that broke still has to clean up. One that fails, or that waits for the site, doesn't keep the next from
   * running, nor the run from adding up what it spent: each has said why in its own record. */
  async cleansUp(steps: readonly { name: string; actor: string; run: (tools: StepTools) => Promise<string | void>; onFailure?: OnFailure; stops?: Stops; asks?: Asks }[]): Promise<void> {
    for (const { name, actor, run, onFailure, stops, asks } of steps) {
      if (this.run.steps.some((s) => s.name === name)) continue;
      this.goTo(name);
      await this.step(name, actor, run, onFailure, stops, asks).catch(() => {});
    }
  }

  /** Closes the windows, which is when Playwright finishes their videos, and lets `finish` add up the run. */
  async close(finish: (run: RunRecord) => void | Promise<void>): Promise<void> {
    for (const a of this.#actors) {
      const window = this.run.windows.find((w) => w.name === a.name)!;
      const trace = `trace-${a.name}.zip`;
      if (untraced.has(a.page)) await a.context.tracing.stop().catch(() => {});
      else await a.context.tracing.stop({ path: join(this.dir, trace) }).then(() => (window.trace = trace), (e: Error) => console.log(`  no trace of ${a.name}: ${e.message.split("\n")[0]}`));
      const video = (a.page as Page).video();
      a.finishEmail?.closing?.();
      try { await a.context.close(); }
      catch (error) {
        if (!this.run.emailGuard) throw error;
        this.run.late = "email-close-failed";
        await a.page.close().catch(() => {});
      }
      if (a.drainPayments) {
        await a.drainPayments();
        if (a.cut.length) appendLate(this.run, "Unexpected payment request during checkout. " + a.cut.join(". "));
      }
      if (!video) continue;
      const name = `video-${a.name}.webm`;
      await video.saveAs(join(this.dir, name)).then(() => (window.video = name), (e: Error) => console.log(`  no video of ${a.name}: ${e.message.split("\n")[0]}`));
      await video.delete().catch(() => {});
    }
    // Nothing can ask any more, and what no step was there for is no part of what the scenario says.
    const { news: late } = await this.#settled();
    if (late.length) {
      const requests = late.map(({ a, w }) => `${a.name}'s wallet: ${w.why ?? `it was asked ${w.asked.what}`}`);
      appendLate(this.run, ...requests);
    }
    if (!this.run.emailGuard) {
      // A relay can answer after the last step took its pictures, including while allSent waits.
      // Count a transaction once even if the relay returned the same hash again.
      const last = this.run.steps.at(-1);
      const known = new Set<string>();
      const fresh = (tx: Tx) => {
        const key = tx.hash.toLowerCase();
        if (known.has(key)) return false;
        known.add(key);
        return true;
      };
      for (const step of this.run.steps) step.tx = step.tx.filter(fresh);
      if (last) for (const actor of this.#actors) {
        const { wallet, relay } = await submissions(actor, 0);
        const record = (by: string, payer: string, sent: (Hex | null)[]) => {
          for (const hash of sent) {
            if (!hash) {
              (last.unresolved ??= []).push(payer);
              last.notes.push("Submission by " + by + " has no confirmed result. Gas is unknown.");
            } else if (fresh({ hash, by })) {
              last.tx.push({ hash, by });
              last.notes.push("A transaction by " + by + " was recorded outside a step.");
            }
          }
        };
        record(actor.name + "'s wallet", actor.name, wallet);
        record("the relay, for " + actor.name, "the relay", [...relay, ...actor.relay.flatMap(r => r.hash ? [r.hash] : [])]);
      }
      await this.#price();
      // A missing receipt leaves the fee unknown regardless of who submitted it.
      for (const step of this.run.steps) for (const tx of step.tx) tx.fee ??= null;
    }
    await finish(this.run);
    if (this.run.emailGuard) {
      if (this.run.late && this.run.late !== "email-first-page-refused") this.run.late = "email-final-check-failed";
      if (this.run.unsent?.moved) this.run.unsent.moved = "email-unexpected-change";
    }
    this.run.endedAt = new Date().toISOString();
    this.save();
  }
}
