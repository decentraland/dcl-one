// Shop scenarios on a deployed testnet site, with real wallets on Amoy and Sepolia and evidence a person can review.
//
// It sends nothing unless it is told to: the wallets sign in, and decline whatever would cost gas or leave something open
// on the Shop. Each run ends there, and fails if any balance moved.
//
//   E2E_ENV_FILE=<private file> node scenario.mts all              runs the batch of web cases, with one page linking their reports
//   E2E_ENV_FILE=<private file> node scenario.mts UC-01 UC-05b …   runs those, a whole use case or one variant of it
//   E2E_ENV_FILE=<private file> node scenario.mts --preflight      the site, both sign-ins and the balances only
//   E2E_ENV_FILE=<private file> node scenario.mts --spend-gas all  runs the journeys and eligible web cases that send, for real
//   --at-once=<n>                                                  how many run at the same time when nothing is sent (3)
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { allSent, leaked, openActor, RELAY_MS, relayFull, signIn, openShop, EmailFirstPage } from "./lib/actor.mts";
import { amoyCase, rehearse } from "./lib/amoy-limits.mts";
import { amoyPlan, runAmoy } from "./lib/amoy-run.mts";
import { emailRentalPhase, onePurchase, type Parcels } from "./lib/email-cases.mts";
import { keepRent, paidPhase, readyToClaim, rentalRun, rentRecord, tenantGas } from "./lib/email-rental.mts";
import { rentalOf } from "./lib/land.mts";
import { purchaseBudget } from "./lib/purchase-fee.mts";
import { claimSelection, CLAIM, RENT, emailBudget, emailCase, heldBesideEmail, paidId, payableEmail, quoteFits } from "./lib/email-budget.mts";
import { emailDiagnostics } from "./lib/email-gate.mts";
import { emailFunds, reconcileEmail, type Mainnets } from "./lib/email-funds.mts";
import { mailFor, type EmailAccount, type Mail } from "./lib/email.mts";
import { guarded, launchWithGraphics } from "./lib/browser.mts";
import { journeyEnv, parseItem, parseTopup } from "./lib/env.mts";
import { appendLate, COVER_ADDRESSES, Evidence, recordHash, saveRecord, saveRun, purchasePictures, newFolder, runFolder, untraced } from "./lib/evidence.mts";
import { TWO_OF_EACH, amountFrom, loopbackAnvil, rpcNodes, walletTransport, type Nodes, fundsOf, planTopUps, permissionFees, readFees, relayBalance, targetFunds, topUp, treasuryShortfall, type ChainClient, type Funds } from "./lib/funding.mts";
import { duplicatePurchase } from "./lib/listing-states.mts";
import { cancelledLocal, localSettings, preparePurchase, protectPurchase, type LocalRun } from "./lib/cancelled-gate.mts";
import { simulatesRelay, simulationAccess } from "./lib/relay-access.mts";
import { acceptanceSeed, localEndpoints } from "./lib/local-acceptance.mts";
import { withOfferSeed } from "./lib/cases-polygon.mts";
import { CASES, localPaidCases, localShopCases } from "./lib/cases.mts";
import { batchMana, storePurchase } from "./lib/world-limits.mts";
import { deployedCards, newCards } from "./lib/new-cards.mts";
import { protectWorldBuy } from "./lib/world-settlement.mts";
import { forbidWorldPayments, localLobby, worldRun } from "./lib/cases-world.mts";
import { withReceipt } from "./lib/stale-buy.mts";
import { withRentalClock } from "./lib/cases-ethereum.mts";
import { AMOY_COUPON_MANAGER, SEPOLIA_LAND } from "./lib/contracts.mts";
import { hatsBlocked, hatsSelection, madeBy, PREPARE, PREPARE_HATS } from "./lib/creator.mts";
import { inboxFrom } from "./lib/inbox.mts";
import { cancelLeftOpen, permissionsNow, putBack } from "./lib/direct.mts";
import { ledger, nothingSent, type Account } from "./lib/ledger.mts";
import { inbox } from "./lib/notifications.mts";
import { allowedTo, AMOY, SEPOLIA, type Place } from "./lib/places.mts";
import { maskAddresses, outcome, plainError, renderIndex, spendOf, totalGas, type BatchRow, type Restored, type RunRecord, listingLeft } from "./lib/report.mts";
import { INDEXED_MS, nothingElse, permissionsAtStart, permissionsOff, SCENARIOS, startsBlocked, useCaseOf, type Context, type Person, type Scenario, type Step } from "./lib/scenarios.mts";
import { batchRecord } from "./lib/history.mts";
import { maskBatch, maskBudget, restoreMasks, tradesMasks, withMaskChecks } from "./lib/masks.mts";
import { emailFailure } from "./lib/email-failure.mts";
import { measureRun, finishVisitor, finishMeasurements, endActingStep, endsWatch } from "./lib/timing.mts";
import { capGas, capMaskFees } from "./lib/fees.mts";
import { forecast, forecastText, leavesOut, type Asked, planned } from "./lib/forecast.mts";
import { accountOf, pickedBy, type Picks } from "./lib/levels.mts";
import { PRICE } from "./lib/plan.mts";
import { dearNow, lines, modeOf, turns, whyStop, type Mode } from "./lib/mode.mts";
import { tellsAt } from "./lib/card.mts";
import { clearItemNotice, profileOrigin, publishProfile, readItemNotice, signedGet } from "./lib/signed.mts";
import { checkSite, remoteOrigin, type Site } from "./lib/target.mts";
import { keyFrom, testnetWallet } from "./lib/wallet.mts";

const IDLE_MS = 5_000;
const NO_INBOX = "an inbox for the codes of the account that signs in by email: the E2E_INBOX_ settings";
const PREFLIGHT: Scenario = { id: "preflight", uc: "Preflight", title: "Site, sign-ins and balances", roles: { a: "seller", b: "buyer" }, steps: () => [] };

/** What the runs on one testnet work with. `maxGas`, `maxBatchGas`: the gas past which a run starts no further step, and a
 * batch no further run there. */
type There = { chain: ChainClient; rpc: string; target: Funds; maxGas: number; maxBatchGas: number };
type Setup = Pick<Context, "item" | "price" | "topup"> & {
  site: Site;
  purchase?: LocalRun;
  simulations: ReturnType<typeof simulationAccess>;
  configuredOrigin?: string;
  paidEmail?: bigint;
  maskGas?: ReturnType<typeof maskBudget>;
  mainnets: Mainnets;
  parcels: Parcels;
  at: Record<Place["name"], There>;
  keys: { treasury: Hex; a: Hex; b: Hex; third?: Hex };
  /** The account that signs in by email, and where its codes are mailed; null with no inbox. It signs in once for all the runs. */
  email: { mail: Mail; account(): Promise<EmailAccount>; other(): Promise<EmailAccount> } | null;
  grantsPort?: string;
  measure: boolean;
  local: boolean;
  runs: string;
  reconcile?: string;
  /** The ID of the rental that the paid claim of UC-30c is about. */
  claiming?: string | undefined;
} & Pick<Mode, "gas" | "holds">;
const placeFor = (scenario: Scenario) => scenario.on ?? AMOY;

const startsOn = (s: Scenario) => s.polygonFirst || s.id === "UC-22e" ? SEPOLIA : placeFor(s);

export async function windowSettings(scenario: Scenario, o: Pick<Setup, "at" | "site" | "gas" | "paidEmail" | "mainnets"> & Partial<Pick<Setup, "parcels" | "claiming">>,
  address: Hex, spent: number, read = emailFunds) {
  const on = startsOn(scenario);
  const { chain, maxGas, maxBatchGas, rpc } = o.at[on.name];
  const check = scenario.email && on === SEPOLIA ? await read(chain, o.site.origin, address, o.mainnets) : undefined;
  const budget = Math.min(maxGas, maxBatchGas - spent);
  if (o.paidEmail && (!check || check.expected.gas < o.paidEmail)) throw new Error("email-balance-insufficient");
  const emailGuard = check ? {
    chain, audit: check.audit,
    dry: !o.gas, diagnostics: emailDiagnostics(),
    ...(paidId(scenario) === RENT || paidId(scenario) === CLAIM ? { rental: rentalRun(o.claiming) } : {}),
    caseId: paidId(scenario), land: paidId(scenario) === RENT ? o.parcels?.rental : o.parcels?.shared, rpc, nonce: check.expected.nonce, pending: check.pending, mainnets: check.mainnets,
    budget: o.paidEmail ?? parseEther(Math.max(0, budget).toFixed(15)),
  } : undefined;
  return { chainId: on.chain.id, check, emailGuard };
}

export async function guardRelays(window: Awaited<ReturnType<typeof openActor>>, scenario: Scenario, origin: string, store: boolean) {
  if (scenario.id === "UC-18n") {
    await window.context.routeWebSocket("**/*", socket => socket.close());
    await window.context.route("**/*", guarded(route => {
      const req = route.request();
      if (new URL(req.url()).origin !== origin || req.redirectedFrom()) return route.abort();
      if (window.wallet.localPurchase?.containsSignature([req.url(), req.postData(), req.headers()])) {
        window.cut.push("The signed acceptance must go only to the local relay");
        return route.abort();
      }
      return route.fallback();
    }));
  }
  if (scenario.polygonFirst || store) {
    // Last line of defence before sign-in and behind the per-case relay handler.
    await window.context.route("**/*", guarded(route => {
      const request = route.request();
      if (request.method() !== "POST" || (!/\/transactions(?:-api|\/|$)/i.test(new URL(request.url()).pathname) &&
          !request.postData()?.includes('"transactionData"'))) return route.fallback();
      window.cut.push("Unexpected relay destination");
      return route.abort();
    }));
  }
}

const amount = (f: Partial<Funds>, { coin }: Place) => [f.gas && `${Number(formatEther(f.gas)).toFixed(3)} ${coin}`, f.mana && `${Number(formatEther(f.mana)).toFixed(2)} MANA`].filter(Boolean).join(" and ") || "nothing";

const signsIn = (o: Setup, x: Person): Step =>
  x.mail
    ? { name: `${x.name} is signed in with an email account`, part: "given", actor: x.name, run: () => x.page.getByRole("button", { name: /^Account: / }).first().waitFor({ timeout: 60_000 }) }
    : { name: `${x.name} signs in`, part: "given", actor: x.name, run: (s) => signIn(x, o.site.origin, IDLE_MS, s) };

/** Signs in by email in a window of its own, the first time that it is asked, and keeps what the browser kept. */
function signsInOnce(mail: Mail, sites: string, nodes: Nodes, gas: boolean, beforeLogin?: (account: Hex, session: string) => Promise<void>): () => Promise<EmailAccount> {
  let once: Promise<EmailAccount> | undefined;
  return () => (once ??= (async () => {
    const browser = await launchWithGraphics();
    try {
      const diagnostics = emailDiagnostics();
      const a = await openActor(browser, { name: "A", mail, transport: walletTransport(nodes), allowedTo: [], sites, holds: true,
        chainId: beforeLogin ? 80002 : SEPOLIA.chain.id, emailGuard: { caseId: "login", beforeLogin, diagnostics, dry: !gas, login: mail.address, nonce: 0, budget: 0n, rpc: "", pending: async () => { throw new Error("email-login-only"); } } });
      await signIn(a, sites, IDLE_MS);
      if (a.cut.length || !a.finishEmail || new URL(a.page.url()).origin !== sites) throw new Error("email-login-refused");
      const storage = await a.context.storageState();
      a.finishEmail.closing?.();
      await a.context.close();
      await a.finishEmail();
      return { address: a.wallet.address, storage, loginReads: diagnostics.refused };
    } finally {
      await browser.close();
    }
  })());
}
/** What takes the place of its key, which only the site has. */
const noKey = (x: Omit<Person, "key">): Person => Object.defineProperty(x, "key", { get: () => { throw new Error(`the key of ${x.name}'s email account isn't here`); } }) as Person;

function setupSteps(o: Setup, scenario: Scenario, a: Person, b: Person): Step[] {
  if (scenario.email || tradesMasks(scenario)) return [];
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
        const plan = planTopUps([
          ...(!scenario.email ? [{ to: a.address, name: "A", funds: fa, needs: needs?.a }] : []),
          ...(!scenario.email || scenario.roles.b ? [{ to: b.address, name: "B", funds: fb, needs: needs?.b }] : []),
        ], target);
        if (!plan.length) return `A holds ${amount(fa, on)}; B holds ${amount(fb, on)}`;
        for (const t of plan) s.note(`${t.name} ${scenario === PREFLIGHT ? "would get" : "gets"} ${amount(t, on)}`);
        if (scenario === PREFLIGHT) {
          const short = treasuryShortfall(await fundsOf(chain, privateKeyToAccount(o.keys.treasury).address), plan, on.coin);
          if (short) throw new Error(`the treasury is short of ${short} on ${on.name}`);
          return `A holds ${amount(fa, on)}; B holds ${amount(fb, on)}; the treasury covers the rest`;
        }
        await topUp(chain, o.keys.treasury, plan, (hash) => s.dispatched(hash, "the treasury"), rpc);
        await Promise.all([a, b].map((x) => x.page?.reload()));
        const [na, nb] = await funds();
        return `A holds ${amount(na, on)}; B holds ${amount(nb, on)}`;
      },
    };
  });
}

const isJourney = (scenario: Scenario) => SCENARIOS.includes(scenario);
/** The last step of a use case that sends, which runs even when another one failed. */
const tidies = (c: Context, people: Person[]): Step => ({
  name: "Nothing that it opened is left open", part: "after", always: true,
  actor: "A and B",
  onFailure: "goes on",
  async run(s) {
    const did: string[] = [];
    const open: string[] = [];
    for (const x of people) {
      const { cancelled, left } = await cancelLeftOpen(c, x, s.note);
      if (cancelled) did.push(`${x.name} cancels ${cancelled === 1 ? "the one listing or offer it left" : `the ${cancelled} listings and offers it left`}`);
      open.push(...left);
    }
    if (open.length) throw new Error([...did, ...open].join("; "));
    return did.length ? did.join("; ") : "There was nothing to cancel";
  },
});

type Participant = Pick<Person, "name" | "address" | "key">;

/** Runs one scenario in fresh windows and writes its report, whatever happens from its first step on. `cleans`: a journey ends
 * by turning the permissions off. `sent`: gets what each of its windows sent, by account, however it ends, with a null for what may have gone out and nobody knows. */
async function runScenario(o: Setup, scenario: Scenario, cleans: boolean, spent: number, sent: Map<Hex, (Hex | null)[]>,
  enter: (people: Participant[]) => Promise<void>): Promise<{ run: RunRecord; dir: string; full: string | null }> {
  const { origin, commit } = o.site;
  const on = placeFor(scenario);
  const { chain, maxGas } = o.at[on.name];
  // Nothing is relayed on Sepolia.
  const relay = on === AMOY ? o.site.payTo : null;
  // A dry issue exercises a refusal in the isolated relay. The normal issue still goes through the free relay.
  if (!o.gas && scenario.id === "UC-22e") scenario = { ...scenario, polygonFirst: true };
  const simulated = simulatesRelay(scenario, o.gas);
  const unsupported = await o.simulations.pending(scenario, o.gas);
  if (unsupported) throw new Error(unsupported);
  const isolated = cancelledLocal(scenario.id);
  if (isolated && (!o.purchase || o.purchase.id !== scenario.id || !o.gas || o.holds ||
      o.purchase.origin !== origin || o.price !== "1" || o.item.itemId !== "0" || on !== AMOY))
    throw new Error("A single isolated local purchase is required");
  const purchase = isolated ? await preparePurchase(o.purchase!, chain, o.item.contract as Hex, relay) : undefined;
  const started = new Date();
  const dir = newFolder(join(o.runs, runFolder(scenario.id, started)));
  const roles = o.gas && scenario.sends === "both" ? { a: "is on the other side of it", b: "is on the other side of it", ...scenario.roles } : scenario.roles;
  const third = o.gas || (scenario.localOnly && !scenario.sends) ? scenario.third : undefined;
  const names = (["a", "b"] as const).filter((x) => roles[x]);
  const keys = { a: scenario.newcomer ? generatePrivateKey() : scenario.creator ? o.keys.third! : o.keys.a, b: scenario.otherBuyer ? o.keys.a : o.keys.b };
  if (scenario.otherBuyer && !scenario.creator) throw new Error("the other buyer is free only when the creator sells");
  const address = (key: Hex) => privateKeyToAccount(key).address;
  if (scenario.email && o.gas) {
    if (!o.paidEmail || o.price !== "1" || on !== SEPOLIA || o.holds || spent !== 0) throw new Error("email-plan-invalid");
  }
  const email = scenario.email ? { mail: o.email!.mail, account: await o.email!.account() } : null;
  const other = email && scenario.secondEmail && o.holds ? await o.email!.other() : null;
  const addresses = { a: email?.account.address ?? address(keys.a), b: address(keys.b) };
  /** What the creator's wallet may send to besides: its own collections, and what ends a discount. */
  const its = scenario.creator ? [AMOY_COUPON_MANAGER, ...new Set((await madeBy(origin, addresses.a)).map((i) => i.contract))] : [];
  if (email && Object.values(o.keys).some(k => address(k).toLowerCase() === addresses.a.toLowerCase())) throw new Error("the email account must be separate from the test wallets");
  const { chainId, check, emailGuard } = await windowSettings(scenario, o, addresses.a, spent);
  if (emailGuard) emailGuard.diagnostics.refused.push(...(email?.account.loginReads ?? []));
  const accounts: Account[] = [
    { who: "The treasury", address: address(o.keys.treasury) },
    { who: "A", address: addresses.a },
    { who: "B", address: addresses.b },
    ...(third ? [{ who: "C", address: address(o.keys.third!) }] : []),
    ...(relay ? [{ who: "The relay", address: relay, shared: true }] : []),
  ];
  const [relayAround, balances] = await Promise.all([relayBalance(chain, relay), o.gas ? null : ledger(chain, accounts)]);
  const store = o.gas && !o.local && storePurchase(scenario.id);
  const browser = await launchWithGraphics(scenario.inWorld);
  const opened: Person[] = [];
  try {
    const open = async (x: "a" | "b"): Promise<Person> => {
      const [name, key, address] = [x.toUpperCase(), keys[x], addresses[x]];
      if (!names.includes(x)) return { name, key, address } as Person;
      const by = x === "a" && email ? { ...email, emailGuard, signedIn: !scenario.signedOut?.includes(x) } : { key };
      const window = await openActor(browser, { name, ...by, transport: walletTransport(o.at), chainId, allowedTo: allowedTo(o.item.contract, o.gas, x === "a" ? its : [], !!o.maskGas && x === "a"), sites: origin, ...(scenario.unfilmed || email ? {} : { videoDir: dir }), initScript: COVER_ADDRESSES, singlePage: isolated || scenario.id === "UC-18n", originalPageOnly: store || simulated, transferCase: simulated ? scenario.id : undefined, privateWindow: isolated || simulated || store || !!email || !!scenario.polygonFirst || !!scenario.inWorld, inWorld: scenario.inWorld, holds: isolated || !!scenario.polygonFirst || o.holds || (!!email && x !== "a" && heldBesideEmail(paidId(scenario), o.gas)) });
      if (scenario.polygonFirst || scenario.id === "UC-22e") {
        window.wallet.beforeSwitch = () => {
          window.cut.push("Network switch before choosing payment");
          throw new Error("The relay must be tried from Sepolia");
        };
      }
      if (simulated) o.simulations.bind(window.wallet);
      await guardRelays(window, scenario, origin, store);
      if (o.maskGas) window.wallet.reserveGas = o.maskGas;
      const actor: Person = "key" in by ? { ...window, address, key } : noKey({ ...window, address });
      opened.push(actor);
      if (scenario.inWorld && o.holds) await forbidWorldPayments(actor);
      if (store) actor.wallet.beforeDirect = () => { throw new Error("Only the relay may submit this purchase"); };
      if ((scenario.inWorld || store) && !o.holds) actor.worldGate = await protectWorldBuy(actor, origin);
      return actor;
    };
    /** The wallet of a use case with three: it has no other name in what the run tells. */
    const openThird = async (): Promise<Person> => {
      const [name, key] = ["C", o.keys.third!];
      const window = await openActor(browser, { name, key, transport: walletTransport(o.at), chainId: on.chain.id, allowedTo: allowedTo(o.item.contract, o.gas), sites: origin, ...(scenario.unfilmed ? { privateWindow: true } : { videoDir: dir }), initScript: COVER_ADDRESSES, holds: o.holds });
      const actor = { ...window, address: address(key), key };
      opened.push(actor);
      return actor;
    };
    const [a, b, c] = await Promise.all([open("a"), open("b"), ...(third ? [openThird()] : [])]);
    if (o.gas && paidId(scenario) === RENT) {
      emailGuard!.rental!.watch(b.wallet);
      b.wallet.reserveGas = tenantGas(SEPOLIA.chain.id);
    }
    const people = [...[a, b].filter((x) => names.includes(x.name.toLowerCase() as "a")), ...(c ? [c] : [])];
    if (newCards(scenario.id)) purchasePictures(a.page, origin);
    const localPurchase = purchase && { ...purchase, lock: await protectPurchase(b, purchase.run) };
    const known = new Set(o.gas && scenario.id !== PREPARE && scenario.id !== "UC-18n" && !isolated && !scenario.inWorld ? (await Promise.all((email ? (scenario.roles.b ? [b] : []) : [a, b]).map((x) => inbox(x.key, origin)))).flat().map((n) => n.id) : []);
    const creatorAddress = ["UC-02i", "UC-22d", "UC-24c"].includes(scenario.id) && o.keys.third ? address(o.keys.third) : undefined;
    const context: Context = { creatorAddress, creatorReads: creatorAddress && scenario.id !== "UC-02i" ? (list, search) => signedGet(o.keys.third!, `${origin}/builder-api/v1/${creatorAddress.toLowerCase()}/${list}${search}`) : undefined, worldLocal: o.local, localPurchase, ...purchaseBudget(scenario.id, o.gas ? emailGuard?.budget : undefined), expected: check?.expected, parcels: o.parcels, ...(emailGuard?.rental ? { rental: { run: emailGuard.rental, listing: () => check!.audit.listing, keep: keepRent } } : {}), walletA: address(o.keys.a), grantsPort: o.grantsPort, gas: o.gas, a, b, ...(c ? { third: c } : {}), known, sites: origin, chain, item: o.item, price: o.price, topup: o.topup };
    if (scenario.id === "UC-05f" && o.gas && !o.holds && !b.mail && !b.wallet.holds &&
        b.key === keys.b && b.address === addresses.b && b.wallet.address.toLowerCase() === b.address.toLowerCase()) {
      const email = tellsAt();
      context.notice = {
        email,
        read: item => readItemNotice(origin, o.configuredOrigin, b.address, keys.b, item, email),
        clear: item => clearItemNotice(origin, o.configuredOrigin, b.address, keys.b, item),
      };
    }
    if (scenario.id === "UC-32h" && o.gas && !o.holds && !a.mail && a.key === o.keys.a && a.address === address(o.keys.a)) {
      profileOrigin(origin, o.configuredOrigin);
      context.profile = { dir, publish: (metadata) => publishProfile(origin, o.configuredOrigin, a.address, o.keys.a, metadata) };
    }
    if (other) context.changeEmail = async () => {
      if (!a.mail || other.address.toLowerCase() === a.address.toLowerCase()) throw new Error("Two different email accounts are required");
      const seen = a.page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.origin === origin && url.pathname.toLowerCase().includes(other.address.toLowerCase());
      }, { timeout: IDLE_MS });
      await a.context.setStorageState(other.storage);
      await a.page.evaluate(() => window.dispatchEvent(new StorageEvent("storage")));
      await seen;
      await a.page.getByRole("button", { name: /^Account: / }).first().waitFor({ timeout: IDLE_MS });
    };
    const signIns = people.filter((x) => !scenario.signedOut?.includes(x.name.toLowerCase() as "a")).map((x) => signsIn(o, x));
    const leavesSetup = scenario.id === PREPARE || newCards(scenario.id);
    const before = !leavesSetup && !scenario.inWorld && !isolated && !email && !scenario.polygonFirst && (o.gas || scenario === PREFLIGHT) ? [...signIns, ...setupSteps(o, scenario, a, b), ...permissionsAtStart(context, scenario.permissions)] : signIns;
    // The page asks for what a journey does as it goes.
    const free = (steps: Step[]): Step[] => steps.map((s) => ({ ...s, asks: s.asks ?? "any" }));
    const journey = isJourney(scenario);
    const tidy = !leavesSetup && !scenario.inWorld && !isolated && !email && !scenario.polygonFirst && !journey && o.gas && scenario !== PREFLIGHT ? tidies(context, people) : null;
    const after = leavesSetup || scenario.inWorld || isolated || scenario === PREFLIGHT || scenario.polygonFirst || !o.gas ? [] : [...(email ? [] : [nothingElse(context)]), ...(cleans ? free([permissionsOff(context, a), permissionsOff(context, b)]) : []), ...(tidy ? [tidy] : [])];
    if (o.maskGas) after.push(await restoreMasks(context));
    // A page may ask for nothing while a use case is set up: what the harness sends then is its own.
    const steps = [...(journey ? free([...before, ...scenario.steps(context)]) : [...before, ...scenario.steps(context)]), ...after];
    const note = [scenario.note, !o.gas && scenario.staged].filter(Boolean).join(" ");
    const run: RunRecord = {
      ...(email ? { emailGuard: emailGuard?.diagnostics ?? emailDiagnostics() } : {}),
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
      windows: people.map((x) => ({ name: x.name, role: x === c ? third! : roles[x.name.toLowerCase() as "a"]!, address: x.address })),
      steps: [],
    };
    measureRun(context, run, o.measure, o.local);
    const evidence = new Evidence(dir, run, (txs) => readFees(chain, txs), maxGas);
    if (email || scenario.unfilmed) for (const x of people) untraced.add(x.page);
    await evidence.film(people, reason => {
      o.reconcile = reason;
      console.error(reason);
    });
    let entered = false;
    try {
      // Every window on the Shop before the first step, so its pictures show them all.
      await Promise.all(people.map((x) => openShop(x, origin, !!email)));
      for (const step of steps) {
        if (step.blocked) break;
        if (!entered && step === steps[signIns.length]) {
          await enter(people);
          entered = true;
        }
        if (endsWatch(step)) await finishMeasurements(context);
        try {
          await evidence.step(step.name, step.actor, step.run, step.onFailure, step.stops, step.asks);
        } finally {
          endActingStep(context);
        }
      }
    } catch (e) {
      // A step has already said why, in the log and in the report.
      if (email && run.steps.every(s => s.ok)) run.late = e instanceof EmailFirstPage ? e.message : "email-window-failed";
      else if (run.steps.every((s) => s.ok)) console.error(`  ${maskAddresses(plainError(e))}`);
      await finishMeasurements(context);
      if (entered) await evidence.cleansUp(steps.filter((x) => x.always));
    } finally {
      await finishMeasurements(context);
      // A window that closes takes the relay's answers with it. This ends as soon as each call has its answer.
      if (o.gas && !check) await Promise.all(people.map((x) => allSent(x, RELAY_MS)));
      await evidence.close(async (r) => {
        const around = await relayAround(r.steps.flatMap(s => s.tx));
        // Read once the windows are closed, when no page can send anything any more.
        if (localPurchase?.lock.state.duplicates) appendLate(r, duplicatePurchase);
        else if (localPurchase && b.cut.length) r.blocked ??= "Repeat the isolated run. " + b.cut.join(". ");
        if (localPurchase && (b.wallet.submissions || b.wallet.bound.length))
          appendLate(r, "An unexpected transaction left the isolated wallet");
        if (scenario.id === "UC-22e" && a.cut.length) appendLate(r, a.cut.join(". "));
        if (store && (a.cut.length || a.wallet.submissions || a.relay.length > 1))
          appendLate(r, "Unexpected wallet or relay request during the Store purchase");
        if (scenario.polygonFirst && people.some(x => x.cut.length || x.wallet.submissions || x.wallet.bound.length))
          appendLate(r, "Unexpected wallet or relay request during the Polygon check");
        if (check) await reconcileEmail(r, a, people.filter(x => x !== a), check, paidId(scenario));
        if (balances) r.unsent = await nothingSent(balances, leaked(people));
        if (o.gas) r.spend = spendOf(r, [...(on === AMOY ? ["the relay"] : []), "the treasury"]).map((s) => (s.payer === "the relay" ? { ...s, ...around } : s));
      });
      if (await finishVisitor(context)) evidence.save();
      if (run.emailOffer) console.error(`A 1 MANA offer ${run.emailOffer.published ? "is still open" : "may still be open"}. It expires at ${run.emailOffer.until}. Check My offers and cancel it manually.`);
      if (run.emailListing) console.error(listingLeft(run.emailListing));
      console.log(`${scenario.uc} = ${outcome(run)}${run.unsent?.moved ? `, ${run.unsent.moved}` : ""}${run.late ? `, asked once it was over: ${maskAddresses(run.late)}` : ""}: ${join(dir, "report.html")}`);
    }
    return { run, dir, full: relayFull(people) };
  } finally {
    for (const x of opened) sent.set(x.address, [...(sent.get(x.address) ?? []), ...(await allSent(x, 0))]);
    await browser.close();
  }
}

function matching(args: string[], picks: Picks, gas: boolean, plan: boolean, cases: readonly Scenario[]): Scenario[] {
  if (hatsSelection(args, !!Object.keys(picks).length, gas)) return [PREPARE_HATS];
  if (args.join() === "--preflight") return [PREFLIGHT];
  if (Object.keys(picks).length) {
    const found = matching(args.length ? args : ["all"], {}, gas, plan, cases).filter((s) => !isJourney(s)).filter(pickedBy(picks));
    if (!found.length) throw new Error(`no use case${gas ? " that sends something" : ""} is of all that`);
    return found;
  }
  const known = gas ? [...SCENARIOS, ...cases.filter((s) => s.sends || plan)] : cases;
  if (args.join() === "all") return [...known];
  const found = args.map((id) => known.filter((s) => s.id === id || s.id.replace(/[a-z]$/, "") === id));
  if (!args.length || found.some((f) => !f.length)) throw new Error(`usage: node scenario.mts [--spend-gas | --plan] [--flow …] [--tier …] [--network …] [--account …] all | --preflight | ${[...new Set(known.map((s) => s.id.replace(/(?<=\d)[a-z]$/, "")))].join(" | ")}`);
  return [...new Set(found.flat())];
}

type Omitted = { id: string; title: string; why: string };

/** A full ID keeps its own admission checks. Groups and filters cannot opt into isolated runs. */
export function chosen(args: string[], picks: Picks, paid: boolean, plan: boolean, cases: readonly Scenario[], omitted: Omitted[] = []) {
  const selected = matching(args, picks, paid, plan, cases).filter(s => {
    if (args.includes(s.id)) return true;
    const why = accountOf(s) === "email" ? "name the email case by its full ID"
      : s.inWorld ? "name the in-world case explicitly"
      : paid && tradesMasks(s) ? "name a supported mask batch separately"
      : paid && s.sends && (s.polygonFirst || cancelledLocal(s.id) || newCards(s.id)) ? "name the isolated purchase or relay case separately"
      : undefined;
    if (!why) return true;
    omitted.push({ id: s.id, title: s.title, why });
    return false;
  });
  if (paid) {
    onePurchase(selected.map(s => s.id));
    if (plan && selected.some(s => s.email && payableEmail(paidId(s)))) emailCase(selected, args);
    if (selected.length > 1) maskBatch(selected, false);
  }
  return selected;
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
export async function tellsPlan(asked: Asked, scenarios: Scenario[], runs: string, simulations: Setup["simulations"], skipped: Omitted[]): Promise<boolean> {
  const would: Scenario[] = [];
  const notCounted: string[] = [];
  const otherBuyers: string[] = [];
  asked = { ...asked, wallets: planned(scenarios, asked.wallets) };
  for (const s of scenarios) {
    if (s === PREFLIGHT) throw new Error("--plan is for use cases");
    if (isJourney(s) || (s.otherBuyer && scenarios.length > 1)) {
      notCounted.push(s.id);
      if (s.otherBuyer) otherBuyers.push(s.id);
      continue;
    }
    const why = await simulations.pending(s, true) ?? await hatsBlocked(s.id, asked.origin, asked.third, asked.at.Amoy.chain) ?? await leavesOut(s, asked);
    if (why) skipped.push({ id: s.id, title: s.title, why });
    else would.push(s);
  }
  const told = await forecast(asked, would, skipped);
  const file = join(newFolder(join(runs, runFolder("plan", new Date()))), "plan.json");
  writeFileSync(file, JSON.stringify({ ...told, notCounted }, null, 1));
  const journeys = scenarios.filter(isJourney);
  if (journeys.length) console.log(`NOT COUNTED BELOW: ${journeys.length === 1 ? "a journey" : `${journeys.length} journeys`}, which this selection would send first with --spend-gas: ${journeys.map((s) => s.id).join(", ")}. --tier full is the same without them.`);
  for (const id of otherBuyers) console.log(`NOT COUNTED BELOW: ${id}. B is another wallet in this case. A batch can run it, but plan it by itself to see its cost.`);
  console.log(`${forecastText(told, asked)}\n\nNothing was sent. The whole plan: ${file}`);
  return true;
}

async function main(): Promise<boolean> {
  const args = process.argv.slice(2);
  const dry = rehearse(args);
  const { gas, holds, atOnce, plan, maxGwei, picks, names } = modeOf(args.filter(arg => arg !== "--rehearse"));
  capGas(maxGwei);
  if (gas && names.includes("UC-01j")) {
    console.log("UC-01j = blocked: The local Shop has no email sign-in for this relay simulation");
    return false;
  }
  const isolated = names.length === 1 && cancelledLocal(names[0]!);
  if (isolated && process.env.E2E_ENV_FILE !== undefined) throw new Error("The isolated purchase takes no environment file");
  if (gas && names.includes("UC-18n")) localEndpoints(process.env);
  const amoyId = amoyCase(names, picks, gas || plan || dry);
  if (amoyId) privateRun = true;
  if (amoyId && plan) {
    console.log(JSON.stringify(amoyPlan(amoyId)));
    return true;
  }
  const env = journeyEnv();
  const nodes = rpcNodes(env);
  const target = remoteOrigin(env.E2E_REMOTE_ORIGIN);
  if (amoyId && (dry || gas && !holds)) return runAmoy(amoyId, env, target, nodes,
    env.E2E_RUNS_DIR ?? fileURLToPath(new URL("../../state/shop-trade-journey/runs", import.meta.url)), maxGwei,
    (mail, check) => signsInOnce(mail, target, nodes, gas, check)(), dry);
  const cases = gas || plan ? await localPaidCases(nodes, env.E2E_LOCAL_SHOP === "1", target, env.E2E_REMOTE_ORIGIN, names.length === 1 ? names[0] : undefined) : CASES;
  const localShop = env.E2E_LOCAL_SHOP === "1" || ["127.0.0.1", "localhost", "[::1]"].includes(new URL(target).hostname);
  const named = !localShop && (gas || plan) && !Object.keys(picks).length ? deployedCards(cases, names) : cases;
  const omitted: Omitted[] = [];
  const selected = chosen(names, picks, gas || plan, plan, named, omitted).map(s => paidPhase(s, env.E2E_EMAIL_RENTAL_PHASE));
  for (const { id, why } of omitted) console.log(id + " left out — " + why);
  if (!selected.length) throw new Error("No case remains in this selection");
  if (gas && selected.some(s => cancelledLocal(s.id)) && (!isolated || selected.length !== 1))
    throw new Error("Name a single isolated local purchase");
  privateRun = selected.some(s => s.email);
  const mail = privateRun && !plan ? inboxFrom(env) : null;
  const mailed = mail && mailFor(mail, "buyer");
  const claiming = gas && selected.length === 1 && paidId(selected[0]!) === CLAIM ? await readyToClaim(rentRecord(), env.E2E_EMAIL_RENTED_LAND, privateKeyToAccount(keyFrom(env, "E2E_BUYER_KEY")).address,
    nodes.Sepolia.chain, () => rentalOf(target, { contract: SEPOLIA_LAND, tokenId: env.E2E_EMAIL_RENTED_LAND! })) : undefined;
  if (gas && selected.length === 1 && payableEmail(paidId(selected[0]!))) {
    await quoteFits(paidId(selected[0]!), nodes.Sepolia.chain, emailBudget(selected, names, env.E2E_MAX_ETH, env.E2E_MAX_BATCH_ETH)!);
  }
  using payment = gas ? claimSelection(selected, names, mailed?.address, env.E2E_MAX_ETH, env.E2E_MAX_BATCH_ETH) : undefined;
  if (selected.some(s => s.polygonFirst && (gas || (plan && s.sends))) && (selected.length !== 1 || names.join() !== "UC-18n"))
    throw new Error("The isolated local relay needs UC-18n by itself");
  const masks = (gas || plan) && selected.some(tradesMasks);
  if (masks) capMaskFees();
  const keys = { treasury: keyFrom(env, "E2E_TREASURY_KEY"), a: keyFrom(env, "E2E_SELLER_KEY"), b: keyFrom(env, "E2E_BUYER_KEY"), ...(env.E2E_CREATOR_KEY ? { third: keyFrom(env, "E2E_CREATOR_KEY") } : {}) };
  if (new Set(Object.values(keys).map((key) => privateKeyToAccount(key).address)).size !== Object.keys(keys).length) throw new Error("the treasury, A, B and the creator must be different wallets");
  const there = (place: Place) => ({ ...nodes[place.name], target: targetFunds(env, place) });
  const gasLimit = (name: string, fallback: string, most: number) => Number(formatEther(amountFrom(env, name, fallback, most)));
  const purchase = gas && isolated ? localSettings(names[0]!, env, privateKeyToAccount(keys.a).address, privateKeyToAccount(keys.b).address) : undefined;
  const site = await checkSite(target);
  if (site.origin !== target) throw new Error("site-origin-mismatch");
  const setup: Setup = {
    simulations: simulationAccess(env, site.origin, nodes, Object.values(keys).map(k => privateKeyToAccount(k).address)),
    keys, purchase,
    email: mail && mailed ? { mail: mailed, account: signsInOnce(mailed, site.origin, nodes, gas), other: signsInOnce(mailFor(mail, "other"), site.origin, nodes, gas) } : null,
    grantsPort: env.E2E_LOCAL_GRANTS_PORT,
    measure: env.E2E_MEASURE === "1",
    local: localShop,
    configuredOrigin: env.E2E_REMOTE_ORIGIN, claiming: claiming?.id, paidEmail: payment?.limit,
    parcels: { shared: env.E2E_EMAIL_LAND, bought: env.E2E_EMAIL_BOUGHT_LAND, rental: env.E2E_EMAIL_RENTED_LAND },
    mainnets: { ethereum: env.E2E_RPC_MAINNET, polygon: env.E2E_RPC_POLYGON },
    item: parseItem(env.E2E_ITEM),
    price: formatEther(amountFrom(env, "E2E_PRICE", "1", 10)),
    topup: parseTopup(env.E2E_TOPUP),
    at: {
      Amoy: { ...there(AMOY), maxGas: gasLimit("E2E_MAX_POL", "0.2", 2), maxBatchGas: gasLimit("E2E_MAX_BATCH_POL", "1.5", 5) },
      Sepolia: { ...there(SEPOLIA), maxGas: gasLimit("E2E_MAX_ETH", "0.01", 0.1), maxBatchGas: gasLimit("E2E_MAX_BATCH_ETH", "0.05", 0.2) },
    },
    gas,
    holds,
    runs: env.E2E_RUNS_DIR ?? fileURLToPath(new URL("../../state/shop-trade-journey/runs", import.meta.url)),
    site,
  };
  if (gas && selected.some(s => newCards(s.id) && s.localOnly) &&
      (names.length !== 1 || selected.length !== 1 || names[0] !== selected[0]!.id || setup.price !== "1" ||
       !await localLobby(setup.at, site.origin, env.E2E_LOCAL_SHOP === "1", env, Object.values(keys).map(key => privateKeyToAccount(key).address))))
    throw new Error("Name one fresh snapshot case with disposable wallets and both local Anvil forks");
  if (!plan || selected.some(s => s.inWorld && s.sends)) worldRun(selected, names, setup.local, holds && !plan,
    setup.local && selected.length === 1 && selected[0]?.inWorld === true && names.length === 1 &&
    await localLobby(setup.at, site.origin, env.E2E_LOCAL_SHOP === "1", env, Object.values(keys).map(key => privateKeyToAccount(key).address)));
  if (gas && selected.some(s => s.id === "UC-08g") && setup.price !== PRICE) throw new Error("UC-08g requires the 1 MANA base price");
  if (masks) {
    const { chain, rpc } = setup.at.Sepolia;
    maskBatch(selected, selected.length === 1 && env.E2E_LOCAL_SHOP === "1" && chain.transport.url === rpc && await loopbackAnvil(chain, SEPOLIA.chain.id));
    if (setup.price !== PRICE) throw new Error("The masks require a price of 1 MANA");
    if (gas) setup.maskGas = maskBudget();
    setup.at.Sepolia.maxBatchGas = Math.min(0.002, setup.at.Sepolia.maxBatchGas);
  }
  const { origin, commit } = setup.site;
  const local = await localShopCases(selected.map(s => withReceipt(s, env.E2E_LOCAL_LAND_RECEIPT, env.E2E_LOCAL_SALE_RECEIPT, env.E2E_LOCAL_CANCEL_PORT, env.E2E_LOCAL_CANCEL_TOKEN)), setup.at, env.E2E_LOCAL_SHOP === "1");
  const phases = local.map(s => s.id === "UC-18n" && (gas || plan) && s.sends && names.join() === s.id
    ? withOfferSeed(s, acceptanceSeed(env, nodes, site, setup.item, privateKeyToAccount(keys.a).address,
      privateKeyToAccount(keys.b).address, Object.values(keys).map(key => privateKeyToAccount(key).address)))
    : emailRentalPhase(s, env.E2E_EMAIL_RENTAL_PHASE, setup.at.Sepolia.chain, setup.parcels.rental));
  const scenarios = await Promise.all(phases.map((s, i) => withRentalClock(withMaskChecks(s, setup.at.Sepolia.chain, phases.slice(i)), setup.at.Sepolia.chain, env.E2E_ADVANCE_RENTAL_TIME === "1")));
  const creatorAt = keys.third && privateKeyToAccount(keys.third).address;
  const here = { a: privateKeyToAccount(keys.a).address, b: privateKeyToAccount(keys.b).address };
  if (plan && setup.price !== PRICE) throw new Error(`--plan is for a price of ${PRICE} MANA: leave E2E_PRICE out`);
  if (plan) return tellsPlan({ origin, item: setup.item, third: creatorAt, at: setup.at, wallets: { A: here.a, B: here.b, "the treasury": privateKeyToAccount(keys.treasury).address, "the relay": setup.site.payTo } }, scenarios.map(s => s.inWorld ? { ...s, worldLocal: setup.local } : s), setup.runs, setup.simulations, omitted);
  console.log(`${origin} at ${commit.slice(0, 10)}, settling on Amoy and Sepolia. ${gas ? "This run sends for real and spends gas" : "This run sends nothing"}`);

  const required = gas && !localShop ? batchMana(selected.map(s => s.id)) : undefined;
  if (required) {
    if (setup.price !== PRICE && selected.some(s => storePurchase(s.id))) throw new Error("These Store purchases require a unit price of 1 MANA");
    const { mana } = await fundsOf(setup.at.Amoy.chain, here.a);
    if (mana < parseEther(String(required)))
      throw new Error(`A needs ${required} MANA and holds ${formatEther(mana)} MANA. No purchase started.`);
  }
  return await runBatch(setup, scenarios, names, atOnce);
}

export async function runBatch(setup: Setup, scenarios: Scenario[], names: string[], atOnce: number, start = runScenario) {
  const { gas, keys, site: { origin, commit }, maskGas: masks } = setup;
  const creatorAt = keys.third && privateKeyToAccount(keys.third).address;
  const here = { a: privateKeyToAccount(keys.a).address, b: privateKeyToAccount(keys.b).address };
  const started = new Date();
  const rows: (BatchRow | undefined)[] = scenarios.map(() => undefined);
  let index = scenarios.length > 1 ? newFolder(join(setup.runs, runFolder(names.includes("all") ? "all" : "some", started))) : null;
  // One that breaks before its first step has no report; the others still run.
  const brokeRow = (scenario: Scenario, e: unknown): BatchRow => ({ of: useCaseOf(scenario, gas), broke: scenario.email ? (e instanceof EmailFirstPage ? "email-first-page-refused" : emailFailure(e, setup.mainnets)) : maskAddresses(plainError(e)) });
  const waits = async (scenario: Scenario): Promise<BatchRow | null> => {
    try {
      const seed = await setup.simulations.pending(scenario, gas) ?? await hatsBlocked(scenario.id, origin, creatorAt, setup.at.Amoy.chain);
      if (scenario.id === "UC-43f" && setup.local) return { of: useCaseOf(scenario, gas), pending: "The local Shop has no email sign-in" };
      const why = seed ?? (startsBlocked(scenario, gas) ? scenario.blocked : scenario.email && !setup.email ? NO_INBOX : await scenario.pending?.(origin, { gas, ...here, third: creatorAt }));
      return why ? { of: useCaseOf(scenario, gas), pending: why } : null;
    } catch (e) {
      return brokeRow(scenario, e);
    }
  };
  const asked = await Promise.all(scenarios.map(waits));
  const sent: Record<Place["name"], Map<Hex, (Hex | null)[]>> = { Amoy: new Map(), Sepolia: new Map() };
  let checkpointFailed = false;
  const snapshot = async (on: Place, { key, address }: Participant, scenario: Scenario) => {
    const name = address === here.a ? "seller" : address === here.b ? "buyer" : address === creatorAt ? "creator"
      : scenario.newcomer ? "new account for " + scenario.id : undefined;
    if (!name) throw new Error("Unrecognized permission owner");
    const { chain } = setup.at[on.name];
    const wallet = testnetWallet({ key, transport: walletTransport(setup.at), allowedTo: allowedTo(setup.item.contract, true) });
    if (wallet.address !== address) throw new Error("Unexpected permission owner");
    const back = await permissionsNow({ chain, item: setup.item }, name, wallet);
    const pending: Restored = { on: on.name, tx: [] };
    wallet.onDispatched = hash => {
      if (checkpointFailed) throw new Error("Permission recording stopped");
      return recordHash(pending.tx, hash, name, () => {
        try {
          saveRestored([...were.values()].map(w => w.pending).filter(r => r.tx.length), false);
        } catch {
          checkpointFailed = true;
          console.log(on.name + " — Could not save " + name + "'s permission record. Check the outstanding permissions before retrying.");
          throw new Error("Permission recording failed");
        }
      });
    };
    return { pending, put: () => ({ chain, sent: sent[on.name].get(address) ?? [], back }),
      costs: () => permissionFees(chain, name, wallet) };
  };
  const were = new Map<string, Awaited<ReturnType<typeof snapshot>>>();
  // Only after admission and sign-in. Keep the first snapshot across cases on this chain, even if a later step fails.
  const enter = async (s: Scenario, people: Participant[]) => {
    if (!gas || s === PREFLIGHT || s.id === PREPARE || s.email || masks || setup.purchase || s.polygonFirst || s.inWorld || newCards(s.id)) return;
    const on = placeFor(s);
    const fresh = await Promise.all(people.map(async person => {
      const id = on.name + person.address;
      return were.has(id) ? undefined : { id, saved: await snapshot(on, person, s) };
    }));
    for (const row of fresh) if (row) were.set(row.id, row.saved);
  };
  const spent = { Amoy: 0, Sepolia: 0 };
  const atItsTurn = turns<BatchRow>(INDEXED_MS);
  const inLine = lines();
  let full: string | null = null;
  const dear = (on: Place) => dearNow(on, setup.at[on.name].chain);
  // Each spends its own wallets' tokens and permissions when it sends, so then they go one by one.
  const checksEmail = (s: Scenario) => s.email && startsOn(s) === SEPOLIA;
  const blockedMask = masks && asked.find(r => r !== null);
  let stopped = !!blockedMask;
  const turn = async (scenario: Scenario, n: number): Promise<BatchRow> => {
    if (gas && setup.reconcile) return { of: useCaseOf(scenario, gas), pending: setup.reconcile };
    if (stopped) {
      return asked[n] ?? { of: useCaseOf(scenario, gas), pending: masks ? "the mask batch stopped before this case" : "the batch stopped at the email account check" };
    }
    const next = scenarios.find((_, m) => m > n && !asked[m]);
    const on = placeFor(scenario);
    const { chain, maxBatchGas } = setup.at[on.name];
    const relayHolds = async () => (on === AMOY && setup.site.payTo ? chain.getBalance({ address: setup.site.payTo }).catch(() => null) : null);
    const stops = async (): Promise<BatchRow | null> => {
      const why = scenario === PREFLIGHT ? null : (on === AMOY ? full : null) ?? whyStop(spent[on.name], maxBatchGas, await relayHolds(), on.coin) ?? (await dear(on));
      return why === null ? null : { of: useCaseOf(scenario, gas), pending: why };
    };
    const cleans = isJourney(scenario) && (!next || next.permissions === "none");
    const run = () => start(setup, scenario, cleans, spent[on.name], sent[on.name], people => enter(scenario, people))
      .then(({ run, dir, full: now }) => ((full ??= now), { run, report: `../${basename(dir)}/report.html` }), e => brokeRow(scenario, e));
    // One that sends may have used up what the next one waits for, or freed it.
    const row = gas ? await atItsTurn(on.name, { waits: () => waits(scenario), stops, mayBeFreed: scenario.mayBeFreed, run, sent: () => [...sent[on.name].values()].flat().length }) : (asked[n] ?? (await inLine(scenario.shares, run)));
    if (masks && (!("run" in row) || outcome(row.run) !== "passed")) stopped = true;
    if (checksEmail(scenario) && ("broke" in row || ("run" in row && outcome(row.run) === "failed"))) stopped = true;
    if ("run" in row) spent[on.name] += totalGas(row.run.spend ?? []);
    else if (gas && "broke" in row) spent[on.name] = Infinity;
    return row;
  };
  const saveBatch = (restored?: Restored[], final = true) => {
    if (!index) return;
    const batch = { site: origin, commit, startedAt: started.toISOString(), rows: rows.filter(r => r !== undefined), restored };
    saveRecord(join(index, "batch.json"), batchRecord(batch));
    if (final) writeFileSync(join(index, "index.html"), renderIndex(batch));
  };
  const saveRestored = (restored: Restored[], final: boolean) => {
    const row = rows[0];
    if (!index && row && "run" in row) {
      const { run } = row;
      const dir = join(setup.runs, basename(dirname(row.report)));
      if (!final) return saveRecord(join(dir, "run.json"), { ...run, restored });
      run.restored = restored;
      run.spend = [...(run.spend ?? []), ...spendOf({ steps: restored }, []).map(s => ({ ...s, payer: s.payer + " restoring permissions" }))];
      saveRun(dir, run);
    } else {
      index ??= newFolder(join(setup.runs, runFolder("some", started)));
      saveBatch(restored, final);
    }
  };
  const all = eachOf(scenarios, scenarios.some(checksEmail) ? 1 : atOnce, async (scenario, n) => {
    const row = await turn(scenario, n);
    if ("pending" in row) console.log(`${row.of.uc} = blocked: ${row.pending}`);
    if ("broke" in row) console.error(`${row.of.uc} = failed: ${row.broke}`);
    rows[n] = row;
    // Rewritten after each one, so a batch that dies leaves what it did.
    saveBatch();
  });
  let permissionsLeft = false;
  await all.finally(async () => {
    const wallets = [...were.values()];
    let next = 0;
    await putBack(wallets.map(w => w.put()), ({ said, left }) => {
      const on = wallets[next++]!.pending.on;
      // Even a short RPC error can append the sender and full call on subsequent lines.
      const summary = (line: string) => line.split(/\r?\n/, 1)[0]!.replace(/0x[0-9a-f]{40,}/gi, "[redacted]");
      console.log([said, ...left].map(line => on + " — " + summary(line)).join("\n"));
      permissionsLeft ||= left.length > 0;
    });
    const restored = (await Promise.all(wallets.map(w => w.costs()))).filter(row => row !== undefined);
    if (restored.length) saveRestored(restored, true);
    // A single case can first need a batch folder during restoration, even if the node then refuses the send.
    else if (index && rows.length === 1) saveBatch();
  });
  if (index) console.log(`\nAll of them: ${join(index, "index.html")}`);
  // One that waits for something is no failure in a batch; asked for alone, it did not do what was asked.
  if (masks) return !stopped && rows.every(r => r && "run" in r && outcome(r.run) === "passed");
  return !permissionsLeft && rows.some((r) => r && !("pending" in r)) && rows.every((r) => r && ("run" in r ? ["passed", "held", ...(rows.length > 1 ? ["blocked"] : [])].includes(outcome(r.run)) : "pending" in r && rows.length > 1));
}

// One run must not end the others, nor leave what it signed open: what nobody waited for is said, and fails the batch.
let privateRun = false;
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.on("unhandledRejection", (e) => {
    console.error(privateRun ? "email-background-failure" : `\nA promise that nobody waited for failed: ${maskAddresses(plainError(e))}`);
    process.exitCode = 1;
  });
  main().then(
    (ok) => {
      if (!ok) process.exitCode = 1;
    },
    (e: unknown) => {
      console.error(privateRun ? emailFailure(e, undefined, "email-setup-failed") : `\n${maskAddresses(plainError(e))}`);
      process.exitCode = 1;
    },
  );
}
