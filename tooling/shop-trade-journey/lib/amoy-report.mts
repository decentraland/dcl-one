import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { RELAY_MS } from "./actor.mts";
import { checksHeld, type PageStage } from "./amoy-pages.mts";
import { CASES } from "./cases.mts";
import { pictured, purchasePictures, safeShopPage, saveRun } from "./evidence.mts";
import { cardCase, limits, type Action } from "./amoy-limits.mts";
import type { ReadFailed } from "./amoy-routes.mts";
import type { RunRecord, StepRecord } from "./report.mts";

const labels: Record<Action, string> = {
  store: "Allow the Store to use MANA", market: "Allow the marketplace to use MANA",
  collection: "Allow the marketplace to transfer items in this collection",
  buy: "Buy with MANA", credits: "Pay with Credits", resale: "Buy the listed copy for 1 MANA",
  list: "List the copy for 1 MANA", reprice: "List the copy again for 1.5 MANA", remove: "Remove the listing",
  offer: "Offer 1 MANA", withdraw: "Cancel the offer", accept: "Accept the offer of 1 MANA",
  transfer: "Transfer the copy", revoke: "Turn off the Store's MANA permission",
};

export function viewFailure(settled: boolean, missing: boolean) {
  return !settled ? "reconcile" : missing ? "visitor result missing" : "payment settled, page check failed";
}

// Only public Shop routes, even in the signed-in window. Never keep a picture across navigation.
async function picture(page: Page, origin: string) {
  const url = new URL(page.url());
  if (url.origin !== origin || !/^\/shop\/(?:overview|item|token|cart|checkout|success)(?:\/|$)/.test(url.pathname)) return;
  purchasePictures(page, origin);
  const safe = async () => page.url() === url.href && await pictured.get(page)!() && await safeShopPage(page, origin);
  if (!await safe()) return;
  await page.waitForFunction(() => Array.from(document.images).every(image => {
    if (image.complete || !image.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return true;
    const rect = image.getBoundingClientRect();
    return rect.width === 0 || rect.height === 0 || rect.bottom <= 0 || rect.right <= 0 ||
      rect.top >= innerHeight || rect.left >= innerWidth;
  }), undefined, { timeout: 5000, polling: 100 }).then(handle => handle.dispose()).catch(() => {});
  if (!await safe()) return;
  const image = await page.screenshot({ timeout: 5000,
    style: "[data-e2e-address], [data-testid^=otp-input], input[type=email], iframe { visibility:hidden!important }" });
  if (await safe() && page.url() === url.href) return image;
}

export function amoyReport(dir: string, id: string, origin: string, dry: boolean) {
  const { uc, title } = CASES.find(c => c.id === id)!;
  const steps = new Map<string, StepRecord>();
  const setup = id === "UC-11g" || id === "UC-18c";
  const actions = limits[id].actions;
  const final = actions.at(-1)!;
  const run: RunRecord = {
    uc, title, scenario: id, on: "Amoy", site: "Shop", commit: "", startedAt: new Date().toISOString(), endedAt: null,
    note: dry ? "Rehearsal. No payment or trade is sent." : "Private screens are omitted. A relay call gets up to " + RELAY_MS / 1000 + " seconds, which assumes the relay's default limits.",
    windows: [{ name: "A", role: "Email account", address: "" }, { name: "Visitor", role: "Signed out", address: "" }],
    planned: [], steps: [],
  };
  function plan(key: string, name: string, actor: string, part: "given" | "when" | "then") {
    run.planned.push({ name, part });
    steps.set(key, { name, actor, at: 0, ms: 0, permissions: 0, ok: false, waits: [], notes: [], tx: [], shots: [] });
  }
  plan("start", "Check the account and the Shop", "A", "given");
  if (setup) plan("setup", id === "UC-11g" ? "The seller lists the copy for 1 MANA" : "The buyer offers 1 MANA", "Counterparty", "given");
  if (cardCase(id)) plan("pack", "Choose the smallest test pack from zero Credits", "A", "when");
  for (const action of actions) {
    plan(action, labels[action], "A", "when");
    if (action !== "revoke" && (action === final || action === "offer"))
      plan("view-" + action, "A visitor checks the result — " + labels[action], "Visitor", "then");
  }
  if (checksHeld(id)) plan("held", "The purchase leaves no Credits on hold notice, including after a reload", "A", "then");
  let failedWrite = false;
  const save = () => {
    try { saveRun(dir, run); }
    catch (error) { failedWrite = true; throw error; }
  };
  let count = 0;
  let current = steps.get("start")!;
  current.at = Date.now();
  run.steps.push(current);
  const end = () => { current.ms = Date.now() - current.at; current.ok = true; };
  function begin(key: string) {
    const next = steps.get(key)!;
    if (next === current) return;
    if (run.planned[run.steps.length]?.name !== next.name) throw new Error("email-step-order");
    end();
    current = next;
    current.at = Date.now();
    run.steps.push(current);
    save();
  }
  async function photo(page: Page, who: "A" | "Visitor") {
    const step = current;
    const image = await picture(page, origin).catch(() => undefined);
    if (image) {
      const file = String(++count).padStart(2, "0") + "-" + who + ".png";
      writeFileSync(join(dir, file), image);
      step.shots.push({ window: who, file });
    } else if (!step.shots.length && !step.notes.length) step.notes.push("Private or unavailable screen omitted.");
    save();
  }
  const readFailed: ReadFailed = (name, outcome) => {
    const status = typeof outcome === "number" ? "HTTP " + outcome : outcome;
    current.notes.push(new Date().toISOString() + " " + name + " — " + status);
  };
  async function pageStopped(page: Page, stage: PageStage) {
    let outage: string | undefined;
    if (stage === "opening the purchase") {
      const url = new URL(page.url());
      if (url.origin === origin && /^\/shop\/(?:item|token)\//.test(url.pathname)) {
        if (await page.getByTestId("payment-outage").isVisible().catch(() => false)) outage = "The Shop showed a payment or price warning";
        else if (await page.getByTestId("item-error").isVisible().catch(() => false)) outage = "The Shop didn't load the item";
      }
    }
    current.notes.push((outage ?? "Stopped while " + stage) + ".");
    await photo(page, "A");
    return outage;
  }
  function notice(check: { skipped: boolean; note: string }) {
    if (check.skipped) {
      const held = steps.get("held");
      if (!held || run.planned.at(-1)?.name !== held.name || run.steps.includes(held)) throw new Error("email-step-order");
      run.planned.pop();
      steps.delete("held");
    } else begin("held");
    current.notes.push(check.note);
  }
  function finish(state: string, reason: string) {
    current.ms = Date.now() - current.at;
    current.ok = state === "passed";
    if (current.ok) current.notes.push(reason);
    else if (state === "held") {
      current.stopped = true;
      current.detail = reason;
    } else {
      current.error = reason;
      if (state === "blocked") {
        current.blocked = true;
        run.blocked = reason;
      }
    }
    run.endedAt = new Date().toISOString();
    save();
  }
  return { run, steps, begin, photo, pageStopped, readFailed, notice, finish, save, failedWrite: () => failedWrite };
}
