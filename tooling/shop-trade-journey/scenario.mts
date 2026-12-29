// Shop scenarios on a deployed testnet site, with real wallets on Amoy and Sepolia and evidence a person can review.
//
// It sends nothing unless it is told to: the wallets sign in, and decline whatever would cost gas or leave something open
// on the Shop. Each run ends there, and fails if any balance moved.
//
//   E2E_ENV_FILE=<private file> node scenario.mts all              runs every use case, with one page that links their reports
//   E2E_ENV_FILE=<private file> node scenario.mts UC-01 UC-05b …   runs those, a whole use case or one variant of it
//   E2E_ENV_FILE=<private file> node scenario.mts --preflight      the site, both sign-ins and the balances only
//   E2E_ENV_FILE=<private file> node scenario.mts --spend-gas all  the journeys and the use cases with something to send, or those it names, for real
//   --at-once=<n>                                                  how many run at the same time when nothing is sent (3)
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { allSent, leaked, openActor, relayFull, signIn } from "./lib/actor.mts";
import { mailFor, type EmailAccount, type Mail } from "./lib/email.mts";
import { launchWithGraphics } from "./lib/browser.mts";
import { journeyEnv, parseItem, parseTopup } from "./lib/env.mts";
import { COVER_ADDRESSES, Evidence, newFolder, runFolder, untraced } from "./lib/evidence.mts";
import { TWO_OF_EACH, amountFrom, clientAt, fundsOf, planTopUps, readFees, relayBalance, targetFunds, topUp, treasuryShortfall, Unconfirmed, type ChainClient, type Funds } from "./lib/funding.mts";
import { CASES } from "./lib/cases.mts";
import { inboxFrom } from "./lib/inbox.mts";
import { cancelLeftOpen, LATE_MS, permissionsNow, putBack, stuckAt } from "./lib/direct.mts";
import { ledger, nothingSent, type Account } from "./lib/ledger.mts";
import { inbox } from "./lib/notifications.mts";
import { AMOY, contractsAt, SEPOLIA, type Place } from "./lib/places.mts";
import { maskAddresses, outcome, plainError, renderIndex, spendOf, totalGas, type BatchRow, type RunRecord } from "./lib/report.mts";
import { INDEXED_MS, nothingElse, permissionsAtStart, permissionsOff, SCENARIOS, startsBlocked, useCaseOf, type Context, type Person, type Scenario, type Step } from "./lib/scenarios.mts";
import { batchRecord } from "./lib/history.mts";
import { capAmoy } from "./lib/fees.mts";
import { forecast, forecastText, leavesOut, type Asked } from "./lib/forecast.mts";
import { pickedBy, type Picks } from "./lib/levels.mts";
import { PRICE } from "./lib/plan.mts";
import { dearNow, lines, modeOf, turns, whyStop, type Mode } from "./lib/mode.mts";
import { checkSite, remoteOrigin, type Site } from "./lib/target.mts";
import { keyFrom, testnetWallet } from "./lib/wallet.mts";

const IDLE_MS = 5_000;
const NO_INBOX = "an inbox for the codes of the account that signs in by email: the E2E_INBOX_ settings";
const PREFLIGHT: Scenario = { id: "preflight", uc: "Preflight", title: "Site, sign-ins and balances", roles: { a: "seller", b: "buyer" }, steps: () => [] };

/** What the runs on one testnet work with. `maxGas`, `maxBatchGas`: the gas past which a run starts no further step, and a
 * batch no further run there. */
type There = { chain: ChainClient; rpc: string | undefined; target: Funds; maxGas: number; maxBatchGas: number };
type Setup = Pick<Context, "item" | "price" | "topup"> & {
  site: Site;
  at: Record<Place["name"], There>;
  keys: { treasury: Hex; a: Hex; b: Hex };
  /** The account that signs in by email, and where its codes are mailed; null with no inbox. It signs in once for all the runs. */
  email: { mail: Mail; account(): Promise<EmailAccount> } | null;
  runs: string;
  /** Why nothing else is sent on a testnet: what the treasury paid there has no receipt. */ unconfirmed: Partial<Record<Place["name"], string>>;
} & Pick<Mode, "gas" | "holds">;
const placeFor = (scenario: Scenario) => scenario.on ?? AMOY;

const amount = (f: Partial<Funds>, { coin }: Place) => [f.gas && `${Number(formatEther(f.gas)).toFixed(3)} ${coin}`, f.mana && `${Number(formatEther(f.mana)).toFixed(2)} MANA`].filter(Boolean).join(" and ") || "nothing";

const signsIn = (o: Setup, x: Person): Step =>
  x.mail
    ? { name: `${x.name} is signed in with an email account`, part: "given", actor: x.name, run: () => x.page.getByRole("button", { name: /^Account: / }).first().waitFor({ timeout: 60_000 }) }
    : { name: `${x.name} signs in`, part: "given", actor: x.name, run: (s) => signIn(x, o.site.origin, IDLE_MS, s) };

/** Signs in by email in a window of its own, the first time that it is asked, and keeps what the browser kept. */
function signsInOnce(mail: Mail, sites: string): () => Promise<EmailAccount> {
  let once: Promise<EmailAccount> | undefined;
  return () => (once ??= (async () => {
    const browser = await launchWithGraphics();
    try {
      const a = await openActor(browser, { name: "A", mail, allowedTo: [], sites, holds: true });
      await signIn(a, sites, IDLE_MS);
      return { address: a.wallet.address, storage: await a.context.storageState() };
    } finally {
      await browser.close();
    }
  })());
}
/** What takes the place of its key, which only the site has. */
const noKey = (x: Omit<Person, "key">): Person => Object.defineProperty(x, "key", { get: () => { throw new Error(`the key of ${x.name}'s email account isn't here`); } }) as Person;

function setupSteps(o: Setup, scenario: Scenario, a: Person, b: Person): Step[] {
  return (scenario === PREFLIGHT ? [AMOY, SEPOLIA] : [placeFor(scenario)]).map((on) => {
    const { chain, target, rpc } = o.at[on.name];
    const funds = () => Promise.all([fundsOf(chain, a.address), fundsOf(chain, b.address)]);
    return {
      name: `Both wallets have funds${scenario === PREFLIGHT ? ` on ${on.name}` : ""}`,
      part: "given",
      actor: "Treasury",
      async run(s) {
        const [fa, fb] = await funds();
        const needs = (scenario.needs ?? (isJourney(scenario) || scenario === PREFLIGHT ? undefined : TWO_OF_EACH))?.(parseEther(o.price));
        const plan = planTopUps([{ to: a.address, name: "A", funds: fa, needs: needs?.a }, { to: b.address, name: "B", funds: fb, needs: needs?.b }], target);
        if (!plan.length) return `A holds ${amount(fa, on)}; B holds ${amount(fb, on)}`;
        for (const t of plan) s.note(`${t.name} ${scenario === PREFLIGHT ? "would get" : "gets"} ${amount(t, on)}`);
        if (scenario === PREFLIGHT) {
          const short = treasuryShortfall(await fundsOf(chain, privateKeyToAccount(o.keys.treasury).address), plan, on.coin);
          if (short) throw new Error(`the treasury is short of ${short} on ${on.name}`);
          return `A holds ${amount(fa, on)}; B holds ${amount(fb, on)}; the treasury covers the rest`;
        }
        await topUp(chain, o.keys.treasury, plan, (hash) => s.sent(hash, "the treasury"), rpc).catch((e: unknown) => {
          if (e instanceof Unconfirmed) o.unconfirmed[on.name] = `${e.message}. This batch sends nothing else there`;
          throw e;
        });
        await Promise.all([a, b].map((x) => x.page?.reload()));
        const [na, nb] = await funds();
        return `A holds ${amount(na, on)}; B holds ${amount(nb, on)}`;
      },
    };
  });
}

/** The contracts the wallets may send transactions to, on each testnet. */
const allowedTo = (o: Setup) => ({ [AMOY.chain.id]: contractsAt(AMOY, [o.item.contract]), [SEPOLIA.chain.id]: contractsAt(SEPOLIA) });
const isJourney = (scenario: Scenario) => SCENARIOS.includes(scenario);
/** The last step of a use case that sends, which runs even when another one failed. */
const tidies = (c: Context, people: Person[]): Step => ({
  name: "Nothing that it opened is left open", part: "after", always: true,
  actor: "A and B",
  onFailure: "goes on",
  async run() {
    const did: string[] = [];
    const open: string[] = [];
    for (const x of people) {
      const { cancelled, left } = await cancelLeftOpen(c, x);
      if (cancelled) did.push(`${x.name} cancels ${cancelled === 1 ? "the one listing or offer it left" : `the ${cancelled} listings and offers it left`}`);
      open.push(...left);
    }
    if (open.length) throw new Error([...did, ...open].join("; "));
    return did.length ? did.join("; ") : "There was nothing to cancel";
  },
});

/** Runs one scenario in fresh windows and writes its report, whatever happens from its first step on. `cleans`: a journey ends
 * by turning the permissions off. `sent`: gets what each of its windows sent, by account, however it ends, with a null for what may have gone out and nobody knows. */
async function runScenario(o: Setup, scenario: Scenario, cleans: boolean, sent: Map<Hex, (Hex | null)[]>): Promise<{ run: RunRecord; dir: string; full: string | null }> {
  const { origin, commit } = o.site;
  const on = placeFor(scenario);
  const { chain, maxGas } = o.at[on.name];
  // Nothing is relayed on Sepolia.
  const relay = on === AMOY ? o.site.payTo : null;
  const started = new Date();
  const dir = newFolder(join(o.runs, runFolder(scenario.id, started)));
  const roles = o.gas && scenario.sends === "both" ? { a: "is on the other side of it", b: "is on the other side of it", ...scenario.roles } : scenario.roles;
  const names = (["a", "b"] as const).filter((x) => roles[x]);
  const keys = { a: scenario.newcomer ? generatePrivateKey() : o.keys.a, b: o.keys.b };
  const address = (key: Hex) => privateKeyToAccount(key).address;
  const email = scenario.email ? { mail: o.email!.mail, account: await o.email!.account() } : null;
  const addresses = { a: email?.account.address ?? address(keys.a), b: address(keys.b) };
  const accounts: Account[] = [
    { who: "The treasury", address: address(o.keys.treasury) },
    { who: "A", address: addresses.a },
    { who: "B", address: addresses.b },
    ...(relay ? [{ who: "The relay", address: relay, shared: true }] : []),
  ];
  const [relayAround, balances] = await Promise.all([relayBalance(chain, relay), o.gas ? null : ledger(chain, accounts)]);
  const browser = await launchWithGraphics();
  const opened: Person[] = [];
  try {
    const open = async (x: "a" | "b"): Promise<Person> => {
      const [name, key, address] = [x.toUpperCase(), keys[x], addresses[x]];
      if (!names.includes(x)) return { name, key, address } as Person;
      const by = x === "a" && email ? { ...email, signedIn: !scenario.signedOut?.includes(x) } : { key };
      const window = await openActor(browser, { name, ...by, chainId: on.chain.id, allowedTo: allowedTo(o), sites: origin, ...(scenario.unfilmed ? {} : { videoDir: dir }), initScript: COVER_ADDRESSES, holds: o.holds });
      const actor: Person = "key" in by ? { ...window, address, key } : noKey({ ...window, address });
      opened.push(actor);
      return actor;
    };
    const [a, b] = await Promise.all([open("a"), open("b")]);
    const people = [a, b].filter((x) => names.includes(x.name.toLowerCase() as "a"));
    const known = new Set(o.gas ? (await Promise.all([a, b].map((x) => inbox(x.key, origin)))).flat().map((n) => n.id) : []);
    const context: Context = { gas: o.gas, a, b, known, sites: origin, chain, item: o.item, price: o.price, topup: o.topup };
    const signIns = people.filter((x) => !scenario.signedOut?.includes(x.name.toLowerCase() as "a")).map((x) => signsIn(o, x));
    const before = o.gas || scenario === PREFLIGHT ? [...signIns, ...setupSteps(o, scenario, a, b), ...permissionsAtStart(context, scenario.permissions)] : signIns;
    // The page asks for what a journey does as it goes.
    const free = (steps: Step[]): Step[] => steps.map((s) => ({ ...s, asks: s.asks ?? "any" }));
    const journey = isJourney(scenario);
    const tidy = !journey && o.gas && scenario !== PREFLIGHT ? tidies(context, people) : null;
    const after = scenario === PREFLIGHT || !o.gas ? [] : [nothingElse(context), ...(cleans ? free([permissionsOff(context, a), permissionsOff(context, b)]) : []), ...(tidy ? [tidy] : [])];
    // A page may ask for nothing while a use case is set up: what the harness sends then is its own.
    const steps = [...(journey ? free([...before, ...scenario.steps(context)]) : [...before, ...scenario.steps(context)]), ...after];
    const note = [scenario.note, !o.gas && scenario.staged].filter(Boolean).join(" ");
    const run: RunRecord = {
      scenario: scenario.id,
      ...(on === AMOY ? {} : { on: on.name }),
      uc: scenario.uc,
      title: scenario.title,
      ...(scenario.missing ? { missing: scenario.missing } : {}),
      ...(note ? { note } : {}),
      // What one with something to send waits for is this very run.
      ...(scenario.blocked && !(o.gas && scenario.sends) ? { blocked: scenario.blocked } : {}),
      site: origin,
      commit,
      startedAt: started.toISOString(),
      endedAt: null,
      planned: steps.map(({ name, part }) => ({ name, part })),
      windows: people.map((x) => ({ name: x.name, role: roles[x.name.toLowerCase() as "a"]!, address: x.address })),
      steps: [],
    };
    const evidence = new Evidence(dir, run, (txs) => readFees(chain, txs), maxGas);
    if (scenario.unfilmed) for (const x of people) untraced.add(x.page);
    await evidence.film(people);
    try {
      // Every window on the Shop before the first step, so its pictures show them all.
      await Promise.all(people.map((x) => x.page.goto(`${origin}/shop`)));
      for (const step of steps) {
        if (step.blocked) break;
        await evidence.step(step.name, step.actor, step.run, step.onFailure, step.stops, step.asks);
      }
    } catch (e) {
      // A step has already said why, in the log and in the report.
      if (run.steps.every((s) => s.ok)) console.error(`  ${maskAddresses(plainError(e))}`);
      // With a transfer of the treasury's on its way, nothing else is sent there, and its case hasn't started.
      if (!o.unconfirmed[on.name]) await evidence.cleanUp(steps.filter((x) => x.always && !run.steps.some((s) => s.name === x.name)));
    } finally {
      // A window that closes takes the relay's answers with it.
      if (o.gas) await Promise.all(people.map((x) => allSent(x, LATE_MS)));
      const around = await relayAround(run.steps.flatMap((s) => s.tx));
      await evidence.close(async (r) => {
        // Read once the windows are closed, when no page can send anything any more.
        if (balances) r.unsent = await nothingSent(balances, leaked(people));
        if (o.gas) r.spend = spendOf(r, [...(on === AMOY ? ["the relay"] : []), "the treasury"]).map((s) => (s.payer === "the relay" ? { ...s, ...around } : s));
      });
      console.log(`${scenario.uc} = ${outcome(run)}${run.unsent?.moved ? `, ${run.unsent.moved}` : ""}${run.late ? `, asked once it was over: ${maskAddresses(run.late)}` : ""}: ${join(dir, "report.html")}`);
    }
    return { run, dir, full: relayFull(people) };
  } finally {
    for (const x of opened) sent.set(x.address, [...(sent.get(x.address) ?? []), ...(await allSent(x, 0))]);
    await browser.close();
  }
}

/** The scenarios a command line names and picks: the use cases, or, when gas may be spent, the journeys and the use cases with
 * something to send. A flow, a level, a testnet or an account picks among the use cases alone. `plan`: with those that
 * send nothing too, to say so. */
function chosen(args: string[], picks: Picks, gas: boolean, plan = false): Scenario[] {
  if (args.join() === "--preflight") return [PREFLIGHT];
  if (Object.keys(picks).length) {
    const found = chosen(args.length ? args : ["all"], {}, gas, plan).filter((s) => !isJourney(s)).filter(pickedBy(picks));
    if (!found.length) throw new Error(`no use case${gas ? " that sends something" : ""} is of all that`);
    return found;
  }
  const known = gas ? [...SCENARIOS, ...CASES.filter((s) => s.sends || plan)] : CASES;
  if (args.join() === "all") return [...known];
  const found = args.map((id) => known.filter((s) => s.id === id || s.id.replace(/[a-z]$/, "") === id));
  if (!args.length || found.some((f) => !f.length)) throw new Error(`usage: node scenario.mts [--spend-gas | --plan] [--flow …] [--tier …] [--network …] [--account …] all | --preflight | ${[...new Set(known.map((s) => s.id.replace(/(?<=\d)[a-z]$/, "")))].join(" | ")}`);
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

/** Says what `scenarios` would send with `--spend-gas`, and leaves it in a file. */
async function tellsPlan(asked: Asked, scenarios: Scenario[], runs: string): Promise<boolean> {
  const skipped: { id: string; title: string; why: string }[] = [];
  const would: Scenario[] = [];
  for (const s of scenarios) {
    if (s === PREFLIGHT) throw new Error("--plan is for use cases");
    if (isJourney(s)) continue;
    const why = await leavesOut(s, asked);
    if (why) skipped.push({ id: s.id, title: s.title, why });
    else would.push(s);
  }
  const told = await forecast(asked, would, skipped);
  const file = join(newFolder(join(runs, runFolder("plan", new Date()))), "plan.json");
  writeFileSync(file, JSON.stringify({ ...told, notCounted: scenarios.filter(isJourney).map((s) => s.id) }, null, 1));
  const journeys = scenarios.filter(isJourney);
  if (journeys.length) console.log(`NOT COUNTED BELOW: ${journeys.length === 1 ? "a journey" : `${journeys.length} journeys`}, which this selection would send first with --spend-gas: ${journeys.map((s) => s.id).join(", ")}. --tier full is the same without them.`);
  console.log(`${forecastText(told, asked)}\n\nNothing was sent. The whole plan: ${file}`);
  return true;
}

async function main(): Promise<boolean> {
  const { gas, holds, atOnce, plan, maxGwei, picks, names } = modeOf(process.argv.slice(2));
  capAmoy(maxGwei);
  const scenarios = chosen(names, picks, gas || plan, plan);
  const env = journeyEnv();
  const keys = { treasury: keyFrom(env, "E2E_TREASURY_KEY"), a: keyFrom(env, "E2E_SELLER_KEY"), b: keyFrom(env, "E2E_BUYER_KEY") };
  if (new Set(Object.values(keys).map((key) => privateKeyToAccount(key).address)).size !== 3) throw new Error("the treasury, A and B must be three different wallets");
  const there = (place: Place, rpc: string | undefined) => ({ chain: clientAt(place, rpc), rpc, target: targetFunds(env, place) });
  const gasLimit = (name: string, fallback: string, most: number) => Number(formatEther(amountFrom(env, name, fallback, most)));
  const site = await checkSite(remoteOrigin(env.E2E_REMOTE_ORIGIN));
  const mail = inboxFrom(env);
  const mailed = mail && mailFor(mail, "buyer");
  const setup: Setup = {
    keys,
    email: mailed && { mail: mailed, account: signsInOnce(mailed, site.origin) },
    item: parseItem(env.E2E_ITEM),
    price: formatEther(amountFrom(env, "E2E_PRICE", "1", 10)),
    topup: parseTopup(env.E2E_TOPUP),
    at: {
      Amoy: { ...there(AMOY, env.E2E_RPC_AMOY), maxGas: gasLimit("E2E_MAX_POL", "0.2", 2), maxBatchGas: gasLimit("E2E_MAX_BATCH_POL", "1.5", 5) },
      Sepolia: { ...there(SEPOLIA, env.E2E_RPC_SEPOLIA), maxGas: gasLimit("E2E_MAX_ETH", "0.01", 0.1), maxBatchGas: gasLimit("E2E_MAX_BATCH_ETH", "0.05", 0.2) },
    },
    gas,
    holds,
    unconfirmed: {},
    runs: env.E2E_RUNS_DIR ?? fileURLToPath(new URL("../../state/shop-trade-journey/runs", import.meta.url)),
    site,
  };
  const { origin, commit } = setup.site;
  const here = { a: privateKeyToAccount(keys.a).address, b: privateKeyToAccount(keys.b).address };
  if (plan && setup.price !== PRICE) throw new Error(`--plan is for a price of ${PRICE} MANA: leave E2E_PRICE out`);
  if (plan) return tellsPlan({ origin, item: setup.item, at: setup.at, wallets: { A: here.a, B: here.b, "the treasury": privateKeyToAccount(keys.treasury).address, "the relay": setup.site.payTo } }, scenarios, setup.runs);
  console.log(`${origin} at ${commit.slice(0, 10)}, settling on Amoy and Sepolia. ${gas ? "This run sends for real and spends gas" : "This run sends nothing"}`);

  const started = new Date();
  const rows: (BatchRow | undefined)[] = scenarios.map(() => undefined);
  const index = scenarios.length > 1 ? newFolder(join(setup.runs, runFolder(names.includes("all") ? "all" : "some", started))) : null;
  // One that breaks before its first step has no report; the others still run.
  const brokeRow = (scenario: Scenario, e: unknown): BatchRow => ({ of: useCaseOf(scenario, gas), broke: maskAddresses(plainError(e)) });
  const waits = async (scenario: Scenario): Promise<BatchRow | null> => {
    try {
      const why = startsBlocked(scenario, gas) ? scenario.blocked : scenario.email && !setup.email ? NO_INBOX : await scenario.pending?.(origin, { gas, ...here });
      return why ? { of: useCaseOf(scenario, gas), pending: why } : null;
    } catch (e) {
      return brokeRow(scenario, e);
    }
  };
  const asked = await Promise.all(scenarios.map(waits));
  // What sends gives and takes permissions as it needs them: they all go back at the end, whatever happened, and wherever the
  // batch stopped.
  const people = gas && scenarios.some((s) => s !== PREFLIGHT) ? ([["A", keys.a], ["B", keys.b]] as const) : [];
  const used = [AMOY, SEPOLIA].filter((p) => scenarios.some((s) => placeFor(s) === p));
  const sent: Record<Place["name"], Map<Hex, (Hex | null)[]>> = { Amoy: new Map(), Sepolia: new Map() };
  const were = await Promise.all(used.flatMap((p) => people.map(async ([name, key]) => {
    const [{ chain }, wallet] = [setup.at[p.name], testnetWallet({ key, allowedTo: allowedTo(setup) })];
    const back = await permissionsNow({ chain, item: setup.item }, name, wallet);
    // What the treasury sent counts once on its testnet.
    return () => ({ chain, sent: [...(sent[p.name].get(wallet.address) ?? []), ...(name === "A" && setup.unconfirmed[p.name] ? [null] : [])], back });
  })));
  const spent = { Amoy: 0, Sepolia: 0 };
  let unsettled = false;
  const atItsTurn = turns<BatchRow>(INDEXED_MS, (on, why) => {
    unsettled = true;
    console.error(`The batch failed on ${on}: ${maskAddresses(why)}`);
  });
  const inLine = lines();
  let full: string | null = null;
  const dear = (on: Place) => dearNow(on, setup.at[on.name].chain);
  // Each spends its own wallets' tokens and permissions when it sends, so then they go one by one.
  const all = eachOf(scenarios, atOnce, async (scenario, n) => {
    const next = scenarios.find((_, m) => m > n && !asked[m]);
    const on = placeFor(scenario);
    const { chain, maxBatchGas } = setup.at[on.name];
    const relayHolds = async () => (on === AMOY && setup.site.payTo ? chain.getBalance({ address: setup.site.payTo }).catch(() => null) : null);
    const stops = async (): Promise<BatchRow | null> => {
      const why = scenario === PREFLIGHT ? null : (on === AMOY ? full : null) ?? whyStop(spent[on.name], maxBatchGas, await relayHolds(), on.coin) ?? (await dear(on));
      return why === null ? null : { of: useCaseOf(scenario, gas), pending: why };
    };
    const cleans = isJourney(scenario) && (!next || next.permissions === "none");
    const run = () => runScenario(setup, scenario, cleans, sent[on.name]).then(({ run, dir, full: now }) => ((full ??= now), { run, report: `../${basename(dir)}/report.html` }), (e) => brokeRow(scenario, e));
    const sentThere = () => [...sent[on.name].values()].flat();
    const ended = (why: string): BatchRow => ({ of: useCaseOf(scenario, gas), pending: maskAddresses(why) });
    // One that sends may have used up what the next one waits for, or freed it.
    const row = gas ? await atItsTurn(on.name, { waits: () => waits(scenario), stops, mayBeFreed: scenario.mayBeFreed, stuck: async () => setup.unconfirmed[on.name] ?? (await stuckAt(chain, sentThere())), ended, run, sent: () => sentThere().length }) : (asked[n] ?? (await inLine(scenario.shares, run)));
    if ("run" in row) spent[on.name] += totalGas(row.run.spend ?? []);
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
  let permissionsLeft = false;
  await all.finally(() => putBack(were.map((w) => w()), ({ said, left }) => {
    console.log([said, ...left].join("\n"));
    permissionsLeft ||= left.length > 0;
  }));
  if (index) console.log(`\nAll of them: ${join(index, "index.html")}`);
  // One that waits for something is no failure in a batch; asked for alone, it did not do what was asked.
  return !permissionsLeft && !unsettled && rows.some((r) => r && !("pending" in r)) && rows.every((r) => r && ("run" in r ? ["passed", "held", ...(rows.length > 1 ? ["blocked"] : [])].includes(outcome(r.run)) : "pending" in r && rows.length > 1));
}

// One run must not end the others, nor leave what it signed open: what nobody waited for is said, and fails the batch.
process.on("unhandledRejection", (e) => {
  console.error(`\nA promise that nobody waited for failed: ${maskAddresses(plainError(e))}`);
  process.exitCode = 1;
});
main().then(
  (ok) => {
    if (!ok) process.exitCode = 1;
  },
  (e: unknown) => {
    console.error(`\n${maskAddresses(plainError(e))}`);
    process.exitCode = 1;
  },
);
