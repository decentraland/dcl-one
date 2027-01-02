import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther, formatGwei, type Hex } from "viem";
import type { Page } from "playwright-core";
import { launchWithGraphics } from "./browser.mts";
import { monitor, validate, type Pins } from "./amoy-chain.mts";
import { counterparty, inspectBook, setupTrade } from "./amoy-book.mts";
import { amoyReport, viewFailure } from "./amoy-report.mts";
import { tokenUrl } from "./shop.mts";
import { claimAmoy, Refused, noPending, limits, requireAmoy as need, tagFor, cardCase, type Action } from "./amoy-limits.mts";
import { amoyGuard, routes, type AmoyGuard, type RecordAction } from "./amoy-guard.mts";
import { protectAmoy } from "./amoy-routes.mts";
import { act, checksHeld, hasHeldFix, heldNote, visitor, type PageStage } from "./amoy-pages.mts";
import { mailFor, type EmailAccount, type Mail } from "./email.mts";
import { checkMainnets } from "./email-funds.mts";
import { CODE_COUNT_LOCKED } from "./login-codes.mts";
import { inboxFrom } from "./inbox.mts";
import { COVER_ADDRESSES, Waiting, newFolder, runFolder, untraced } from "./evidence.mts";
import type { Nodes } from "./funding.mts";

export function amoyPlan(id: string) {
  const { mana, credits, actions, gas, calls, forecast } = limits[id];
  const setup = id === "UC-11g" ? "A lists for 1 MANA" : id === "UC-18c" ? "B offers 1 MANA" : undefined;
  return { id, chain: 80002, setup, actions, mana, credits, testPacks: Number(cardCase(id)), calls, gas,
    polAt70Gwei: formatEther(forecast), notice: "Forecast only. The relay's gas cannot be capped inside a call." };
}

export async function amoyMainnets(account: Hex, env: NodeJS.ProcessEnv, read?: Parameters<typeof checkMainnets>[2]) {
  await checkMainnets(account, { ethereum: env.E2E_RPC_MAINNET, polygon: env.E2E_RPC_POLYGON }, read)
    .catch(() => { throw new Refused("mainnet balances unavailable or nonzero"); });
}

type Observation = "visitor" | "page";
export async function settlement(check: () => Promise<void>, finish: () => void, failure?: Observation) {
  await check();
  finish();
  return failure ? viewFailure(true, failure === "visitor") : "passed";
}

// A held request may leave the Shop waiting for a button. A page error may also precede the judgment.
export async function rehearsal(acting: Promise<void>, gate: AmoyGuard) {
  need(gate.dry);
  await Promise.race([acting.catch(() => {}), gate.stoppedAt]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([gate.drain(), new Promise<void>(resolve => {
      timer = setTimeout(() => { gate.stop("judgment timed out"); resolve(); }, 120_000);
    })]);
  } finally { clearTimeout(timer); }
  need(gate.held(), "rehearsal ended before judgment");
}

type Login = (mail: Mail, check: (address: Hex, session: string) => Promise<void>) => Promise<EmailAccount>;

// What a run reaches outside this file. The tests replace it, with their own folder for the claims.
const outside = { launch: launchWithGraphics, mainnets: amoyMainnets, inspectBook, monitor, act, claims: undefined as string | undefined,
  pause: (ms: number) => new Promise<void>(done => setTimeout(done, ms)) };

/** Why a login failed, in words that can't hold the address or the code: a browser's error can quote both. */
export function loginFailure(error: unknown): string {
  const { name, message } = error instanceof Error ? error : new Error();
  if (message === CODE_COUNT_LOCKED) return CODE_COUNT_LOCKED;
  if (/^email-[a-z-]+$/.test(message)) return message;
  if (message.startsWith("the page refuses the address")) return "the login page refused the address";
  if (/^no code came to the inbox in \d+ s$/.test(message)) return "the sign-in code did not arrive";
  return name === "TimeoutError" ? "a page took too long" : "another error, " + name;
}

// Keep private inputs and browser errors out of the steps, the report and the log.
export async function runAmoy(id: string, env: NodeJS.ProcessEnv, origin: string, nodes: Nodes, runs: string, maxGwei: number, login: Login, dry = false, parts = outside) {
  const inbox = inboxFrom(env);
  need(inbox);
  const mail = mailFor(inbox, tagFor(id));
  if (dry) noPending();
  const attempt = dry ? undefined : claimAmoy(id, mail.address, parts.claims);
  const history = amoyReport(newFolder(join(runs, runFolder(id, new Date()))), id, origin, dry);
  const actions: Partial<Record<Action, Parameters<RecordAction>[1]>> = {};
  const views: Partial<Record<Action, { own?: number; visitor?: number | string }>> = {};
  const report = Object.assign(history.run, { plan: amoyPlan(id), result: "blocked", phase: "private input", actions, views, open: [] as string[] });
  const save = history.save;
  // Retain a possibly cancelled order alongside its replacement until the last canonical check.
  let current: string | undefined;
  const track = (trade?: string) => {
    current = trade;
    if (trade) report.open.push(trade);
    save();
  };
  const record: RecordAction = (action, data) => {
    const update = actions[action] = { ...actions[action], ...data };
    const step = history.steps.get(action)!;
    if (update.hash) step.tx = [{ hash: update.hash, by: "the relay, for A", fee: update.costWei ? Number(formatEther(BigInt(update.costWei))) : null }];
    if (data.received) step.notes.push("Receipt at " + new Date(data.received).toISOString());
    save();
  };
  let possible = false, missing = false;
  let pageProblem: Observation | undefined;
  let outage: string | undefined;
  let result = "reconcile";
  let policy: AmoyGuard | undefined;
  const setup = id === "UC-11g" || id === "UC-18c";
  try {
    save();
    need(!process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG && env.E2E_LOCAL_SHOP !== "1" &&
      env.E2E_AMOY_CASE && new URL(nodes.Amoy.rpc).protocol === "https:");
    const t = validate(JSON.parse(readFileSync(env.E2E_AMOY_CASE, "utf8")) as Pins, id, origin);
    report.commit = t.commit;
    counterparty(t, env);
    if (!dry) {
      report.phase = "mainnet balances";
      await parts.mainnets(t.account, env);
    }
    const chain = parts.monitor(t, nodes.Amoy.chain, maxGwei, undefined, undefined, {
      dry, gas: price => {
        if (dry) history.steps.get("start")!.notes.push("Gas price " + formatGwei(price) + " gwei (rehearsal)");
      },
    });
    report.phase = "listing, offers and stock";
    await parts.inspectBook(t, track);
    report.phase = "site, chain, nonces, balances and permissions";
    await chain.check();
    report.phase = "isolated email login";
    let session = "";
    // The browser only sees a request that was cut, so what the check threw is kept here.
    let unchecked: unknown;
    const enter = () => login(mail, async (address, token) => {
      try {
        need(address.toLowerCase() === t.account.toLowerCase(), "login account");
        await chain.check();
      } catch (error) {
        unchecked = error;
        throw error;
      }
      session = token;
    });
    // Nothing can be bought before the login, so one that fails is tried once more, and so is a check
    // that got no answer. A check that refuses ends the run.
    const failed = (error: unknown) => {
      const refused = [unchecked, error].find(e => e instanceof Refused);
      if (refused) throw refused;
      history.steps.get("start")!.notes.push("Login failed: " + (unchecked ? "the check of the account and the chain got no answer" : loginFailure(error)));
      save();
    };
    const account = await enter().catch(async error => {
      failed(error);
      await parts.pause(20_000);
      session = "";
      unchecked = undefined;
      return enter().catch(again => { failed(again); throw again; });
    });
    need(account.address.toLowerCase() === t.account.toLowerCase(), "login account");
    need(session);
    if (dry && setup) {
      report.result = "held";
      history.finish("held", "Preflight only. No counterparty trade was signed or posted.");
      console.log(id + " rehearsal stopped at preflight");
      return true;
    }
    const browser = await parts.launch();
    const close: (() => Promise<void>)[] = [];
    const observations = new Map<Action, Promise<number>>();
    let page: Page, observer: Page;
    const photo = () => history.photo(page, "A");
    const gate = amoyGuard(t, session, chain, record, track, action => {
      if (action === "revoke") return;
      const seen = visitor(observer, t, action, chain.mints, gate);
      observations.set(action, seen);
      void seen.then(at => {
        (views[action] ??= {}).visitor = at;
        save();
      }).catch(() => { missing = true; });
    }, undefined, { dry, before: async (action, path) => {
      history.begin(path === routes.pack ? "pack" : action);
      if (dry) noPending();
      if (action === "store" || action === "market" || action === "collection") history.steps.get(action)!.permissions = 1;
      await photo();
    } });
    policy = gate;
    try {
      const window = async (publicPage: boolean) => {
        const context = await browser.newContext({ serviceWorkers: "block", storageState: publicPage ? undefined : account.storage });
        await context.addInitScript({ content: `if (location.origin === ${JSON.stringify(origin)}) { ${COVER_ADDRESSES} }` });
        const page = await context.newPage();
        untraced.add(page);
        close.push(await protectAmoy(page, t, gate, publicPage, history.readFailed));
        return page;
      };
      page = await window(false);
      observer = await window(true);
      report.phase = "Shop overview";
      const cap = limits[id];
      const checkNotice = !dry && checksHeld(id);
      const supported = checkNotice && hasHeldFix(t.commit);
      const ready = async () => {
        await photo();
        await observer.goto(origin + "/shop/overview");
        await history.photo(observer, "Visitor");
        need(gate.active());
        if (setup) {
          need(!dry, "counterparty trade in rehearsal");
          report.phase = "counterparty trade";
          history.begin("setup");
          possible = true;
          report.result = "reconcile";
          save();
          await setupTrade(t, env, async () => { await chain.check(); need(gate.active()); }, track)();
          await observer.goto(tokenUrl(origin, { contract: t.collection, tokenId: t.token }));
          await history.photo(observer, "Visitor");
        }
        report.phase = "Shop action";
        possible = !dry;
        if (possible) report.result = "reconcile";
        history.begin(cardCase(id) ? "pack" : cap.actions[0]);
      };
      const own = async (action: Action, credits?: () => Promise<unknown>) => {
        const view = views[action] ??= {};
        view.own = Date.now();
        save();
        await photo();
        await gate.drain();
        need(gate.active());
        if (action === "revoke") {
          view.visitor = "not applicable";
          history.steps.get(action)!.notes.push("Settings is private. A visitor check is not applicable.");
        }
        else {
          history.begin("view-" + action);
          const seen = observations.get(action);
          need(seen, "visitor observation missing");
          // Check the completed purchase before any settlement polling can reload the page.
          const notice = checkNotice && action === "credits"
            ? await heldNote(page, supported, gate.earlierHold()).catch(() => ({ skipped: false, failed: true, note: "Could not read the Credits notice on both views" }))
            : undefined;
          if (credits) await credits();
          try { view.visitor = await seen; }
          catch { missing = true; throw new Refused("visitor result missing"); }
          finally { await history.photo(observer, "Visitor"); }
          if (notice) {
            history.notice(notice);
            if (notice.failed) pageProblem = "page";
          }
          if (action === "offer") {
            history.begin("withdraw");
            // The account cancels in My items. Show the public offer instead of that private page.
            await history.photo(observer, "Visitor");
          }
        }
        save();
      };
      let stage: PageStage = "opening the Shop";
      const acting = parts.act(page, t, gate, own, photo, ready, name => { stage = name; });
      if (dry) {
        try { await rehearsal(acting, gate); }
        catch (error) {
          const reason = await history.pageStopped(page, stage);
          if (reason) throw new Refused(reason);
          throw error;
        }
      } else {
        try { await acting; }
        catch (error) {
          outage = await history.pageStopped(page, stage);
          if (!gate.active() || report.phase !== "Shop action") throw error;
          pageProblem = missing ? "visitor" : "page";
        }
        report.phase = "final reconciliation";
        await gate.drain();
      }
    } finally {
      try {
        // Closing the windows would lose the hash of a call that the relay is still sending.
        if (!dry) await gate.close();
        await Promise.all(close.map(finish => finish()));
      }
      finally { await browser.close(); }
    }
    if (dry) {
      need(gate.held());
      report.result = "held";
      history.finish("held", "The first request matched and was held before submission.");
      console.log(id + " rehearsal held");
      return true;
    }
    need(!history.failedWrite(), "report write failed");
    const verdict = await settlement(() => chain.check(false), () => gate.finish(), pageProblem);
    report.open = current ? [current] : [];
    if (verdict !== "passed") {
      result = verdict;
      throw new Refused(verdict);
    }
    report.result = "passed";
    report.phase = "settled";
    history.finish("passed", "The Shop result and receipts agree.");
    attempt!.settled();
    console.log(id + " passed");
    return true;
  } catch (error) {
    report.result = possible ? result : "blocked";
    if (!possible && policy?.earlierHold() && checksHeld(id))
      history.steps.get("start")!.notes.push("Credits notice not checked because another purchase was pending at the start.");
    const reason = policy?.reason() || (error instanceof Waiting ? "checkout needs a person" :
      error instanceof Refused && error.message !== "email-amoy-refused" ? error.message : outage ?? report.phase);
    try { history.finish(report.result, report.result === reason ? reason : report.result + " — " + reason); }
    catch {
      console.error(id + (possible ? " reconcile. Report write failed." : " blocked. Report write failed."));
      return false;
    }
    console.error(id + " " + report.result + (report.result === reason ? "" : " at " + reason) +
      (possible ? ". Check the result and open trades manually before another run." : dry ? "" : ". The attempt has been consumed."));
    if (!possible) attempt?.settled();
    return false;
  }
}
