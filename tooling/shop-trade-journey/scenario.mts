// Shop scenarios on a deployed testnet site, with real wallets on Amoy and evidence a person can review.
//
// It sends nothing unless it is told to: the wallets sign in, and decline whatever would cost gas or leave something open
// on the Shop. Each run ends there, and fails if any balance moved.
//
//   E2E_ENV_FILE=<private file> node scenario.mts all              runs every use case, with one page that links their reports
//   E2E_ENV_FILE=<private file> node scenario.mts UC-01 UC-05b …   runs those, a whole use case or one variant of it
//   E2E_ENV_FILE=<private file> node scenario.mts --preflight      the site, both sign-ins and the balances only
//   E2E_ENV_FILE=<private file> node scenario.mts --spend-gas all  the journeys (lib/scenarios.mts), or those it names, sending for real
//   --at-once=<n>                                                  how many run at the same time when nothing is sent (3)
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { leaked, openActor, signIn } from "./lib/actor.mts";
import { launchWithGraphics } from "./lib/browser.mts";
import { AMOY_CREDITS_MANAGER, AMOY_TRADE_CONTRACTS } from "./lib/contracts.mts";
import { journeyEnv, parseItem, parseTopup } from "./lib/env.mts";
import { COVER_ADDRESSES, Evidence, newFolder, runFolder } from "./lib/evidence.mts";
import { amoyClient, amountFrom, fundsOf, planTopUps, readFees, relayBalance, targetFunds, topUp, treasuryShortfall, type AmoyClient, type Funds } from "./lib/funding.mts";
import { CASES } from "./lib/cases.mts";
import { ledger, type Account } from "./lib/ledger.mts";
import { inbox } from "./lib/notifications.mts";
import { maskAddresses, outcome, plainError, renderIndex, spendOf, type BatchRow, type RunRecord } from "./lib/report.mts";
import { nothingElse, permissionsAtStart, permissionsOff, SCENARIOS, startsBlocked, useCaseOf, type Context, type Person, type Scenario, type Step } from "./lib/scenarios.mts";
import { batchRecord } from "./lib/history.mts";
import { checkSite, remoteOrigin, type Site } from "./lib/target.mts";
import { keyFrom } from "./lib/wallet.mts";

const IDLE_MS = 5_000;
const PREFLIGHT: Scenario = { id: "preflight", uc: "Preflight", title: "Site, sign-ins and balances", roles: { a: "seller", b: "buyer" }, steps: () => [] };

type Setup = Pick<Context, "item" | "price" | "topup"> & {
  site: Site;
  amoy: AmoyClient;
  rpc?: string;
  keys: { treasury: Hex; a: Hex; b: Hex };
  target: Funds;
  maxPol: number;
  runs: string;
  /** Whether it may send transactions and signatures that cost gas. */
  gas: boolean;
};

const holding = (f: Funds) => `${Number(formatEther(f.pol)).toFixed(3)} POL and ${Number(formatEther(f.mana)).toFixed(2)} MANA`;

const signsIn = (o: Setup, x: Person): Step => ({ name: `${x.name} signs in`, part: "given", actor: x.name, run: (s) => signIn(x, o.site.origin, IDLE_MS, s) });

function setupSteps(o: Setup, scenario: Scenario, a: Person, b: Person): Step[] {
  const funds = () => Promise.all([fundsOf(o.amoy, a.address), fundsOf(o.amoy, b.address)]);
  return [
    {
      name: "Both wallets have funds",
      part: "given",
      actor: "Treasury",
      async run(s) {
        const [fa, fb] = await funds();
        const needs = scenario.needs?.(parseEther(o.price));
        const plan = planTopUps([{ to: a.address, name: "A", funds: fa, needs: needs?.a }, { to: b.address, name: "B", funds: fb, needs: needs?.b }], o.target);
        if (!plan.length) return `A holds ${holding(fa)}; B holds ${holding(fb)}`;
        for (const t of plan) {
          const parts = [t.pol > 0n && `${Number(formatEther(t.pol)).toFixed(3)} POL`, t.mana > 0n && `${Number(formatEther(t.mana)).toFixed(2)} MANA`];
          s.note(`${t.name} ${scenario === PREFLIGHT ? "would get" : "gets"} ${parts.filter(Boolean).join(" and ")}`);
        }
        if (scenario === PREFLIGHT) {
          const short = treasuryShortfall(await fundsOf(o.amoy, privateKeyToAccount(o.keys.treasury).address), plan);
          if (short) throw new Error(`the treasury is short of ${short} on Amoy`);
          return `A holds ${holding(fa)}; B holds ${holding(fb)}; the treasury covers the rest`;
        }
        await topUp(o.amoy, o.keys.treasury, plan, (hash) => s.sent(hash, "the treasury"), o.rpc);
        await Promise.all([a.page.reload(), b.page.reload()]);
        const [na, nb] = await funds();
        return `A holds ${holding(na)}; B holds ${holding(nb)}`;
      },
    },
  ];
}

/** Runs one scenario in fresh windows and writes its report, whatever happens from its first step on. `cleans`: it ends by turning the permissions off. */
async function runScenario(o: Setup, scenario: Scenario, cleans: boolean): Promise<{ run: RunRecord; dir: string }> {
  const { origin, commit } = o.site;
  const started = new Date();
  const dir = newFolder(join(o.runs, runFolder(scenario.id, started)));
  const names = (["a", "b"] as const).filter((x) => scenario.roles[x]);
  const keys = { a: scenario.newcomer ? generatePrivateKey() : o.keys.a, b: o.keys.b };
  const address = (key: Hex) => privateKeyToAccount(key).address;
  const accounts: Account[] = [
    { who: "The treasury", address: address(o.keys.treasury) },
    { who: "A", address: address(keys.a) },
    { who: "B", address: address(keys.b) },
    ...(o.site.payTo ? [{ who: "The relay", address: o.site.payTo, shared: true }] : []),
  ];
  const [relayAround, balances] = await Promise.all([relayBalance(o.amoy, o.site.payTo), o.gas ? null : ledger(o.amoy, accounts)]);
  const browser = await launchWithGraphics();
  try {
    const open = async (x: "a" | "b"): Promise<Person> => {
      const [name, key] = [x.toUpperCase(), keys[x]];
      const person = { name, key, address: address(key) };
      if (!names.includes(x)) return person as Person;
      const allowedTo = [...AMOY_TRADE_CONTRACTS, AMOY_CREDITS_MANAGER, o.item.contract];
      return { ...(await openActor(browser, { name, key, allowedTo, sites: origin, videoDir: dir, initScript: COVER_ADDRESSES, holds: !o.gas })), ...person };
    };
    const [a, b] = await Promise.all([open("a"), open("b")]);
    const people = [a, b].filter((x) => names.includes(x.name.toLowerCase() as "a"));
    const known = new Set(o.gas ? (await Promise.all(people.map((x) => inbox(x.key, origin)))).flat().map((n) => n.id) : []);
    const context: Context = { a, b, known, sites: origin, amoy: o.amoy, item: o.item, price: o.price, topup: o.topup };
    const signIns = people.filter((x) => !scenario.signedOut?.includes(x.name.toLowerCase() as "a")).map((x) => signsIn(o, x));
    const before = o.gas || scenario === PREFLIGHT ? [...signIns, ...setupSteps(o, scenario, a, b), ...permissionsAtStart(context, scenario.permissions)] : signIns;
    const after = scenario === PREFLIGHT || !o.gas ? [] : [nothingElse(context), ...(cleans ? [permissionsOff(context, a), permissionsOff(context, b)] : [])];
    const steps = [...before, ...scenario.steps(context), ...after];
    const run: RunRecord = {
      scenario: scenario.id,
      uc: scenario.uc,
      title: scenario.title,
      ...(scenario.missing ? { missing: scenario.missing } : {}),
      ...(scenario.note ? { note: scenario.note } : {}),
      ...(scenario.blocked ? { blocked: scenario.blocked } : {}),
      site: origin,
      commit,
      startedAt: started.toISOString(),
      endedAt: null,
      planned: steps.map(({ name, part }) => ({ name, part })),
      windows: people.map((x) => ({ name: x.name, role: scenario.roles[x.name.toLowerCase() as "a"]!, address: x.address })),
      steps: [],
    };
    const evidence = new Evidence(dir, run, (txs) => readFees(o.amoy, txs), o.maxPol);
    await evidence.film(people);
    try {
      // Every window on the Shop before the first step, so its pictures show them all.
      await Promise.all(people.map((x) => x.page.goto(`${origin}/shop`)));
      for (const step of steps) {
        if (step.blocked) break;
        await evidence.step(step.name, step.actor, step.run, step.onFailure, step.stops);
      }
    } catch (e) {
      // A step has already said why, in the log and in the report.
      if (run.steps.every((s) => s.ok)) console.error(`  ${maskAddresses(plainError(e))}`);
    } finally {
      const around = await relayAround(run.steps.flatMap((s) => s.tx));
      await evidence.close(async (r) => {
        // Read once the windows are closed, when no page can send anything any more.
        if (balances) {
          const read = await balances().catch((e) => ({ balances: [], moved: `they could not be read after the run: ${plainError(e)}` }));
          r.unsent = { ...read, moved: [read.moved, leaked(people)].filter(Boolean).join("; ") || null };
        }
        if (o.gas) r.spend = spendOf(r, ["the relay", "the treasury"]).map((s) => (s.payer === "the relay" ? { ...s, ...around } : s));
      });
      console.log(`${scenario.uc} = ${outcome(run)}${run.unsent?.moved ? `, ${run.unsent.moved}` : ""}: ${join(dir, "report.html")}`);
    }
    return { run, dir };
  } finally {
    await browser.close();
  }
}

/** The scenarios `args` name: the use cases, which never send, or, when gas may be spent, the journeys. */
function chosen(args: string[], gas: boolean): Scenario[] {
  if (args.join() === "--preflight") return [PREFLIGHT];
  const known = gas ? SCENARIOS : CASES;
  if (args.join() === "all") return [...known];
  const found = args.map((id) => known.filter((s) => s.id === id || s.id.replace(/[a-z]$/, "") === id));
  if (!args.length || found.some((f) => !f.length)) throw new Error(`usage: node scenario.mts [--spend-gas] all | --preflight | ${[...new Set(known.map((s) => s.id.replace(/(?<=\d)[a-z]$/, "")))].join(" | ")}`);
  return [...new Set(found.flat())];
}

/** Runs `work` on each item, `limit` at a time, starting them in order. */
async function eachOf<T>(items: T[], limit: number, work: (item: T, n: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const n = next++;
      await work(items[n]!, n);
    }
  }));
}

async function main(): Promise<boolean> {
  const given = process.argv.slice(2);
  const gas = given.includes("--spend-gas");
  const atOnce = Number(given.find((a) => a.startsWith("--at-once="))?.split("=")[1] ?? 3);
  if (!Number.isInteger(atOnce) || atOnce < 1 || atOnce > 6) throw new Error("--at-once takes a number from 1 to 6");
  const scenarios = chosen(given.filter((a) => a !== "--spend-gas" && !a.startsWith("--at-once=")), gas);
  const env = journeyEnv();
  const keys = { treasury: keyFrom(env, "E2E_TREASURY_KEY"), a: keyFrom(env, "E2E_SELLER_KEY"), b: keyFrom(env, "E2E_BUYER_KEY") };
  if (new Set(Object.values(keys).map((key) => privateKeyToAccount(key).address)).size !== 3) throw new Error("the treasury, A and B must be three different wallets");
  const setup: Setup = {
    keys,
    item: parseItem(env.E2E_ITEM),
    price: formatEther(amountFrom(env, "E2E_PRICE", "1", 10)),
    topup: parseTopup(env.E2E_TOPUP),
    target: targetFunds(env),
    maxPol: Number(formatEther(amountFrom(env, "E2E_MAX_POL", "0.2", 2))),
    amoy: amoyClient(env.E2E_RPC_AMOY),
    rpc: env.E2E_RPC_AMOY,
    gas,
    runs: env.E2E_RUNS_DIR ?? fileURLToPath(new URL("../../state/shop-trade-journey/runs", import.meta.url)),
    site: await checkSite(remoteOrigin(env.E2E_REMOTE_ORIGIN)),
  };
  const { origin, commit } = setup.site;
  console.log(`${origin} at ${commit.slice(0, 10)}, settling on Amoy. ${gas ? "This run sends for real and spends gas" : "This run sends nothing"}`);

  const started = new Date();
  const rows: (BatchRow | undefined)[] = scenarios.map(() => undefined);
  const index = scenarios.length > 1 ? newFolder(join(setup.runs, runFolder(given.includes("all") ? "all" : "some", started))) : null;
  // One that breaks before its first step has no report; the others still run.
  const brokeRow = (scenario: Scenario, e: unknown): BatchRow => ({ of: useCaseOf(scenario), broke: maskAddresses(plainError(e)) });
  const asked = await Promise.all(
    scenarios.map(async (scenario): Promise<BatchRow | null> => {
      try {
        const why = startsBlocked(scenario) ? scenario.blocked : await scenario.pending?.(origin);
        return why ? { of: useCaseOf(scenario), pending: why } : null;
      } catch (e) {
        return brokeRow(scenario, e);
      }
    }),
  );
  // Each spends its own wallets' tokens and permissions when it sends, so then they go one by one.
  await eachOf(scenarios, gas ? 1 : atOnce, async (scenario, n) => {
    const next = scenarios.find((_, m) => m > n && !asked[m]);
    const row = asked[n] ?? (await runScenario(setup, scenario, !next || next.permissions === "none").then(({ run, dir }) => ({ run, report: `../${basename(dir)}/report.html` }), (e) => brokeRow(scenario, e)));
    if ("pending" in row) console.log(`${row.of.uc} = blocked: ${row.pending}`);
    if ("broke" in row) console.error(`${row.of.uc} = failed: ${row.broke}`);
    rows[n] = row;
    // Rewritten after each one, so a batch that dies leaves what it did.
    if (index) {
      const batch = { site: origin, commit, startedAt: started.toISOString(), rows: rows.filter((r) => r !== undefined) };
      writeFileSync(join(index, "index.html"), renderIndex(batch));
      writeFileSync(join(index, "batch.json"), JSON.stringify(batchRecord(batch), null, 2));
    }
  });
  if (index) console.log(`\nAll of them: ${join(index, "index.html")}`);
  // One that waits for something is no failure in a batch; asked for alone, it did not do what was asked.
  return rows.every((r) => r && ("run" in r ? ["passed", "held", ...(rows.length > 1 ? ["blocked"] : [])].includes(outcome(r.run)) : "pending" in r && rows.length > 1));
}

main().then(
  (ok) => {
    if (!ok) process.exitCode = 1;
  },
  (e: unknown) => {
    console.error(`\n${maskAddresses(plainError(e))}`);
    process.exitCode = 1;
  },
);
