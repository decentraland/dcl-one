// `--plan`: what a selection would send if it ran with `--spend-gas` now, and what it would cost, against what each wallet
// holds. It only reads: the chain, and the Shop's answers about who owns what.
import { payableEmail } from "./email-budget.mts";
import { formatEther, type Hex } from "viem";
import { maskPermission, tradesMasks } from "./masks.mts";
import { isSet, permissionsOf } from "./direct.mts";
import { gweiLimit, gweiNow } from "./fees.mts";
import { fundsOf, TREASURY_GAS, type ChainClient, type Funds } from "./funding.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_NAME_SALES, SEPOLIA_RENTALS } from "./contracts.mts";
import { overRentals } from "./land.mts";
import { accountOf, flowsOf, tierOf } from "./levels.mts";
import { LEAST_RELAY_POL, relayShort, tooDear } from "./mode.mts";
import { AMOY, SEPOLIA, type Place } from "./places.mts";
import { batchMana } from "./world-limits.mts";
import { costBy, costOf, measured, planOf, relayCalls, shortOf, WITH_ESTATES, type Allows, type Cost, type Entry, type Holds, type Price, type Sent, type Short, type Start, type Wallet } from "./plan.mts";
import type { Scenario } from "./scenarios.mts";
import { idleTokens, offersOn, type Item } from "./shop.mts";
import { PREPARE, readHats, type HatsState } from "./creator.mts";
import { STORE } from "./stops.mts";

type Name = Place["name"];
export type Asked = {
  origin: string;
  item: Item;
  /** The creator's wallet, which is the third one of the use cases with three. */
  third?: Hex;
  wallets: { A: Hex; B: Hex; "the treasury": Hex; "the relay": Hex | null };
  at: Record<Name, { chain: ChainClient; target: Funds; maxGas: number; maxBatchGas: number }>;
};

const number = ({ gas, mana }: Funds) => ({ gas: Number(formatEther(gas)), mana: Number(formatEther(mana)) });

async function walletNow({ origin, item, at }: Asked, place: Place, address: Hex, withEstates: boolean, withMasks = false): Promise<Wallet> {
  const { chain } = at[place.name];
  const of = place === AMOY ? item.contract.toLowerCase() : SEPOLIA_LAND;
  // One with an open offer is left alone, as the use cases do.
  const free = async (contract: string) => {
    const offers = await Promise.all((await idleTokens(origin, contract, address)).map((t) => offersOn(origin, t)));
    return offers.filter((o) => o?.length === 0).length;
  };
  const [funds, tokens, estates, on, ended] = await Promise.all([fundsOf(chain, address), free(of), withEstates ? free(SEPOLIA_ESTATES) : undefined, permissionsOf({ chain, item }, { address }), place === SEPOLIA ? overRentals(origin, address) : []]);
  const allowed = (what: "MANA" | "items", spender: string, its = of): Allows => {
    const p = on.find((q) => q.what === what && q.for === spender && (what === "MANA" || (q.of ?? of) === its));
    return p?.partly ? "partly" : !!p;
  };
  const allows = {
    market: allowed("MANA", place.marketplace), items: allowed("items", place.marketplace),
    ...(place === AMOY ? { store: allowed("MANA", STORE) } : { rentals: allowed("MANA", SEPOLIA_RENTALS), holds: allowed("items", SEPOLIA_RENTALS), holdsEstates: allowed("items", SEPOLIA_RENTALS, SEPOLIA_ESTATES), sellsEstates: allowed("items", place.marketplace, SEPOLIA_ESTATES), sellsNames: allowed("items", place.marketplace, SEPOLIA_NAMES), names: allowed("MANA", SEPOLIA_NAME_SALES) }),
  };
  const masks = withMasks ? { masks: await free(SEPOLIA_MASKS) } : {};
  const approval = withMasks ? { masks: await isSet({ chain, item }, { address }, maskPermission, true) } : {};
  return { ...number(funds), raw: funds, ...masks, tokens, ...(estates === undefined ? {} : { estates }), ended: ended.length, allows: { ...allows, ...approval }, others: on.length - Object.values(allows).filter(Boolean).length };
}

const NOTHING: Wallet = { gas: 0, mana: 0, tokens: 0, allows: {} };
/** The three prices of a plan: today's, the run's limit, and at most, with every call taking the most gas that it has and the
 * relay refusing what it can refuse. */
type Three = { now: number; atLimit: number; most: number };
export type Block = {
  purchase?: { mana: number; held: number; short: number };
  on: Name; coin: Place["coin"]; gwei: number; maxGwei: number;
  total: Three;
  payers: Record<string, Three & { transactions: number; gives: Cost["gives"]; holds: { gas: number; mana: number } | null }>;
  /** Who runs short at each price, the first one first. */
  short: Record<keyof Three, Short[]>;
  wontStart: string | null;
  /** The use case that the batch would stop before, at each price, over its limit. */
  stopsBefore: Record<keyof Three, string | null>;
  /** Those that could go over the limit of a run by themselves, and stop halfway. */
  overOwn: string[];
  relayCalls?: { A: number; B: number; creator?: number };
  /** The use case where the relay would take no more calls from each, counting only this batch's. */
  relayStops?: { A: string | null; B: string | null };
};
export type Told = Omit<Entry, "sends"> & Three & { otherTopUps?: Partial<Record<"atLimit" | "most", { does: string; cost: number }[]>>; sends: (Sent & Three & { measured: boolean })[]; flows: string[]; tier: string | null; account: string | null };
export type Forecast = { at: string; site: string; entries: Told[]; blocks: Block[]; skipped: { id: string; title: string; why: string }[] };

/** The relay takes this many calls a day from each wallet, unless the site sets another number. */
export const RELAY_CALLS_A_DAY = 30;

/** What a plan says of the cases, and of each wallet, with nothing read any more. `holds`: by who pays. */
export function tell(cases: Scenario[], start: Start, on: Place, read: { hats?: HatsState; gwei: number; maxGwei: number; maxGas: number; maxBatchGas: number; target: Funds; holds: Record<string, Holds | null> }): { entries: Told[]; block: Block } {
  const { gwei, maxGwei, maxGas, maxBatchGas, target } = read;
  const prices = { now: { gwei, how: "usual" }, atLimit: { gwei: maxGwei, how: "usual" }, most: { gwei: maxGwei, how: "high" } } as const satisfies Record<keyof Three, Price>;
  const mana = on === AMOY && cases.every(s => !s.localOnly && !s.worldLocal) ? batchMana(cases.map(s => s.id)) : undefined;
  const held = start.Amoy.A.mana;
  const planAt = (price: Price) => planOf(cases, start, { Amoy: target, Sepolia: target }, { Amoy: price, Sepolia: price }, read.hats);
  // What each wallet has left decides who gets more on the way, so each price has its own plan.
  const plans = { now: planAt(prices.now), atLimit: planAt(prices.atLimit), most: planAt(prices.most) };
  const sum = (entries: Entry[], price: Price) => [...costBy(entries, price).values()].reduce((n, c) => n + c.cost, 0);
  const three = (of: (key: keyof Three) => number): Three => ({ now: of("now"), atLimit: of("atLimit"), most: of("most") });
  const caseOf = new Map(cases.map((s) => [s.id, s]));
  const entries = plans.now.map((e, i): Told => {
    const s = caseOf.get(e.id);
    // Earlier gas spending can change both the amount and the need for a later transfer.
    const topUps = (key: keyof Three) => plans[key][i]!.sends.filter(t => t.gives);
    const current = topUps("now");
    const otherTopUps: Told["otherTopUps"] = {};
    for (const key of ["atLimit", "most"] as const) {
      const other = topUps(key);
      if (current.length !== other.length || other.some((t, n) => t.does !== current[n]?.does))
        otherTopUps[key] = other.map(t => ({ does: t.does, cost: costOf(t.gas, prices[key]) }));
    }
    return {
      ...e, ...(Object.keys(otherTopUps).length && { otherTopUps }), ...three((key) => sum(plans[key].filter((x) => x.id === e.id), prices[key])),
      sends: e.sends.map((t) => ({ ...t, ...three((key) => costOf(t.gas, prices[key])), measured: measured(t.gas) })),
      flows: s ? flowsOf(s) : [], tier: s ? tierOf(s) : null, account: s ? accountOf(s) : null,
    };
  });
  const by = { now: costBy(plans.now, prices.now), atLimit: costBy(plans.atLimit, prices.atLimit), most: costBy(plans.most, prices.most) };
  const known = Object.fromEntries(Object.entries(read.holds).flatMap(([who, h]) => (h ? [[who, h]] : [])));
  const stopped = (key: keyof Three) => {
    let spent = 0;
    return entries.find((e) => {
      const over = spent > maxBatchGas;
      spent += e[key];
      return over && caseOf.has(e.id);
    })?.id ?? null;
  };
  const refused = (who: "A" | "B") => {
    let calls = 0;
    return entries.find((e) => (calls += relayCalls([e], who)) > RELAY_CALLS_A_DAY)?.id ?? null;
  };
  return {
    entries,
    block: {
      on: on.name, coin: on.coin, gwei, maxGwei,
      ...(mana ? { purchase: { mana, held, short: Math.max(0, mana - held) } } : {}),
      total: three((key) => sum(plans[key], prices[key])),
      payers: Object.fromEntries([...new Set([...by.now.keys(), ...by.atLimit.keys(), ...by.most.keys()])].map((who) => {
        const { transactions, gives } = by.now.get(who) ?? { transactions: 0, gives: { gas: 0, mana: 0 } };
        const holds = read.holds[who];
        return [who, { ...three((key) => by[key].get(who)?.cost ?? 0), transactions, gives, holds: holds ? { gas: holds.gas, mana: holds.mana } : null }];
      })),
      short: { now: shortOf(plans.now, prices.now, known), atLimit: shortOf(plans.atLimit, prices.atLimit, known), most: shortOf(plans.most, prices.most, known) },
      wontStart: tooDear(gwei, maxGwei, on.name) ?? (on === AMOY ? relayShort(read.holds["the relay"]?.gas) : null),
      stopsBefore: { now: stopped("now"), atLimit: stopped("atLimit"), most: stopped("most") },
      overOwn: entries.filter((e) => e.most > maxGas && caseOf.has(e.id)).map((e) => e.id),
      ...(on === AMOY ? { relayCalls: { A: relayCalls(entries, "A"), B: relayCalls(entries, "B"), ...(relayCalls(entries, "the creator") ? { creator: relayCalls(entries, "the creator") } : {}) }, relayStops: { A: refused("A"), B: refused("B") } } : {}),
    },
  };
}

/** What `tell` needs of a testnet, as it is now. `cases`: those that it is for. */
export async function readNow(o: Asked, p: Place, cases: Pick<Scenario, "id" | "creator">[]): Promise<{ start: Start; read: Parameters<typeof tell>[3] }> {
  const { chain, target, maxGas, maxBatchGas } = o.at[p.name];
  let hats: HatsState | undefined;
  if (p === AMOY && o.third && cases.some(s => s.id === PREPARE)) hats = (await readHats(o.origin, o.third, chain, true)).state;
  const withEstates = p === SEPOLIA && cases.some((s) => WITH_ESTATES.includes(s.id));
  const relay = p === AMOY ? o.wallets["the relay"] : null;
  const creator = cases.some(s => s.creator && s.id !== PREPARE);
  if (creator && !o.third) throw new Error("Missing creator for the plan");
  const [A, B, gwei, treasury, relayed, raw] = await Promise.all([walletNow(o, p, o.wallets.A, withEstates, p === SEPOLIA && cases.some(tradesMasks)), walletNow(o, p, o.wallets.B, withEstates), gweiNow(p.chain.id, chain), fundsOf(chain, o.wallets["the treasury"]), relay ? fundsOf(chain, relay) : null, creator ? fundsOf(chain, o.third!) : null]);
  const holds = {
    A: { gas: A.gas, mana: A.mana, keeps: 0 }, B: { gas: B.gas, mana: B.mana, keeps: 0 },
    ...(raw && { "the creator": { ...number(raw), keeps: 0 } }),
    "the treasury": { ...number(treasury), keeps: Number(formatEther(TREASURY_GAS[p.coin])) },
    "the relay": relayed && { ...number(relayed), keeps: LEAST_RELAY_POL },
  };
  return {
    start: { Amoy: { A: NOTHING, B: NOTHING }, Sepolia: { A: NOTHING, B: NOTHING }, [p.name]: { A, B, ...(raw && { "the creator": { ...NOTHING, ...number(raw), raw } }) } },
    read: { ...(hats && { hats }), gwei, maxGwei: gweiLimit(p.chain.id), maxGas, maxBatchGas, target, holds },
  };
}

/** Whose funds a plan reads. A case with the other buyer swaps the two wallets, as its run does, and is planned alone: a plan
 * follows a single B through all its cases. */
export const planned = (cases: readonly Pick<Scenario, "otherBuyer">[], wallets: Asked["wallets"]): Asked["wallets"] =>
  cases.length === 1 && cases[0]!.otherBuyer ? { ...wallets, A: wallets.B, B: wallets.A } : wallets;

/** Why a plan leaves a use case out, or null. What one before it may free is for the plan to follow, as a run asks at its turn. */
export async function leavesOut(s: Scenario, o: Pick<Asked, "origin" | "wallets" | "third">): Promise<string | null> {
  if (s.email && !payableEmail(s.id)) return s.blocked ?? "this email case runs without gas only";
  if (!s.sends) return s.blocked ? `it waits for ${s.blocked}` : "it sends nothing";
  return s.mayBeFreed ? null : ((await s.pending?.(o.origin, { gas: true, a: o.wallets.A, b: o.wallets.B, third: o.third })) ?? null);
}

/** `skipped`: what the selection has and wouldn't run, with the reason. */
export async function forecast(o: Asked, cases: Scenario[], skipped: Forecast["skipped"]): Promise<Forecast> {
  const told = await Promise.all([AMOY, SEPOLIA].flatMap((p) => {
    const there = cases.filter((s) => (s.on ?? AMOY) === p);
    return there.length ? [readNow(o, p, there).then(({ start, read }) => tell(there, start, p, read))] : [];
  }));
  return { at: new Date().toISOString(), site: o.origin, entries: told.flatMap((t) => t.entries), blocks: told.map((t) => t.block), skipped };
}

const coins = (n: number, coin: string) => (n && n < 0.0001 ? `under 0.0001 ${coin}` : `${n.toFixed(4)} ${coin}`);
const shortText = ({ who, at, gas, mana }: Short, coin: string) => `${who}, at ${at}: ${[gas && `${coins(gas, coin)} more`, mana && `${mana.toFixed(2)} more test MANA`].filter(Boolean).join(" and ")} would cover all of it`;

/** The same, to read in a terminal. */
export function forecastText({ entries, blocks, skipped }: Forecast, { at }: Pick<Asked, "at">): string {
  const lines: string[] = [];
  for (const b of blocks) {
    const cost = (c: Three) => `${coins(c.now, b.coin)} now, ${coins(c.atLimit, b.coin)} at ${b.maxGwei} gwei, ${coins(c.most, b.coin)} at most`;
    lines.push(`\n${b.on}`);
    if (b.purchase) {
      const { mana, held, short } = b.purchase;
      lines.push(`  A needs ${mana} MANA and holds ${held} MANA.` +
        (short ? ` A is short by ${short.toFixed(2)} MANA. The batch cannot start.` : "") + " No top-up or permission change.");
    }
    for (const e of entries.filter((x) => x.on === b.on)) {
      lines.push(`\n  ${e.id}. ${e.title}: ${cost(e)}`);
      if (e.cant) lines.push(`    It would stop there: ${e.cant}`);
      if (e.notCounted) lines.push(`    NOT COUNTED: ${e.notCounted}`);
      for (const t of e.sends) {
        const gas = t.gives || ["UC-33a", "UC-33f", "UC-43b"].includes(e.id) ? `gas ${t.now} ${b.coin} now, ${t.atLimit} ${b.coin} at ${b.maxGwei} gwei, ${t.most} ${b.coin} at most`
          : t.paidBy === t.by ? "pays its gas" : `${t.paidBy} pays the gas`;
        lines.push(`    ${t.part.padEnd(8)}  ${t.by}: ${t.does} (${gas}${t.spare ? ", only if needed" : ""})`);
      }
      for (const key of ["atLimit", "most"] as const) {
        const transfers = e.otherTopUps?.[key];
        if (!transfers) continue;
        const label = key === "atLimit" ? `at ${b.maxGwei} gwei` : "at most";
        lines.push(`    top-ups ${label} instead: ` + (transfers.map(t => `the treasury: ${t.does} (gas ${t.cost} ${b.coin})`).join(", ") || "none"));
      }
      for (const s of e.signs) lines.push(`    signs     ${s.by}: ${s.what}. ${s.lets}`);
      for (const m of e.moves) lines.push(`    moves     ${m.mana} MANA from ${m.from} to ${m.to}`);
      for (const x of e.stays) lines.push(`    stays     ${x}`);
    }
    const uncounted = entries.filter((x) => x.on === b.on && x.notCounted).map((x) => x.id);
    lines.push(`\n  In all${uncounted.length ? `, without ${uncounted.join(", ")}` : ""}, with gas at ${b.gwei < 0.001 ? "under 0.001" : b.gwei.toFixed(1)} gwei: ${cost(b.total)}`);
    for (const [payer, c] of Object.entries(b.payers)) {
      const gives = c.gives.gas || c.gives.mana ? `, and it transfers ${[c.gives.gas && coins(c.gives.gas, b.coin), c.gives.mana && `${c.gives.mana.toFixed(2)} test MANA`].filter(Boolean).join(" and ")}` : "";
      lines.push(`    ${payer}: ${c.transactions} transaction${c.transactions === 1 ? "" : "s"}, ${cost(c)}${gives}${c.holds ? `; it holds ${coins(c.holds.gas, b.coin)}${c.gives.mana ? ` and ${c.holds.mana.toFixed(2)} test MANA` : ""}` : ""}`);
    }
    if (b.relayCalls) {
      lines.push(`    The relay sets its own price: past ${b.maxGwei} gwei nothing starts, but what it already took can cost more`);
      lines.push(`    Calls that the relay takes, of ${RELAY_CALLS_A_DAY} a day from each: ${b.relayCalls.A} from A and ${b.relayCalls.B} from B. The ones already taken today aren't counted`);
      if (b.relayCalls.creator) lines.push("    Calls from the creator to the relay " + b.relayCalls.creator);
      for (const [who, id] of Object.entries(b.relayStops ?? {})) if (id) lines.push(`    It would take no more from ${who} in ${id}, and nothing else would start on ${b.on}`);
    }
    // Over the limit nothing starts, so what it would cost at that price is nobody's worry.
    const [when, short] = ([["Now", b.wontStart ? [] : b.short.now], [`At ${b.maxGwei} gwei`, b.short.atLimit], ["At most", b.short.most]] as const).find(([, l]) => l.length) ?? [];
    lines.push(short ? `    ${when}, runs short first: ${short.map((s) => shortText(s, b.coin)).join("; then ")}` : "    Nobody runs short of what these would take, not even at most");
    if (b.wontStart) lines.push(`    It wouldn't start now: ${b.wontStart}`);
    const [then, stops] = ([["Now", b.wontStart ? null : b.stopsBefore.now], [`At ${b.maxGwei} gwei`, b.stopsBefore.atLimit], ["At most", b.stopsBefore.most]] as const).find(([, id]) => id) ?? [];
    if (stops) lines.push(`    ${then}, it would stop before ${stops}, over its limit of ${at[b.on].maxBatchGas} ${b.coin}`);
    if (b.overOwn.length) lines.push(`    At most, over their own limit of ${at[b.on].maxGas} ${b.coin}, where a run stops halfway and cleans up: ${b.overOwn.join(", ")}`);
  }
  if (skipped.length) lines.push("\nSelected, and it wouldn't run", ...skipped.map((s) => `  ${s.id}. ${s.title}: ${s.why}`));
  return lines.join("\n");
}
