// A scenario run as one HTML page a person can review: each step with who acted, both windows at its end, how long it
// took, what it waited for and the transactions it sent. Pure functions over the run's record; evidence.mts writes it.
import type { Hex } from "viem";
import type { Balance } from "./ledger.mts";
import { escape, page } from "./page.mts";
import { AMOY, SEPOLIA, type Place as Testnet } from "./places.mts";
import type { Box } from "./presses.mts";

/** `by`: who paid for it, such as "the relay, for A" or "A's wallet"; `fee`: what it cost, once it is mined. */
export type Tx = { hash: Hex; by: string; fee?: number | null; /** What it asked for and used, where both are known. */ gas?: { asked: number; used: number } };
/** `press`: where the test presses next. `wrong`: what shouldn't be there. Both are places in the picture. */
export type Shot = { window: string; file: string; caption?: string; press?: Box; wrong?: Box };
export type StepRecord = {
  name: string;
  actor: string;
  /** When it started. */
  at: number;
  ok: boolean;
  ms: number;
  /** How many permissions the Shop asked the wallet for. */
  permissions: number;
  detail?: string;
  error?: string;
  waits: { what: string; ms: number }[];
  notes: string[];
  tx: Tx[];
  unresolved?: string[];
  shots: Shot[];
  /** The run ended here, as it should: the wallet was asked for what would cost gas, and declined. */
  stopped?: boolean;
  /** The case stopped here because a prerequisite was missing. */
  blocked?: boolean;
  /** A side check: its failure is shown, and the scenario's result stands without it. */
  aside?: boolean;
};
/** A step's place in its use case: what must be so before it, what A and B do, what must follow, and the tidying up. */
export type Part = "given" | "when" | "then" | "after";
/** A scenario as a use case. `missing`: a result the site is known not to give where it runs, and why. */
export type UseCase = { uc: string; title: string; planned: { name: string; part: Part }[]; missing?: { what: string; why: string }[] };
export type ListingLeft = { price: string; until: string; published: boolean; state: "bought" | "rented" | "open" | "unknown"; rent?: true; id?: string };
/** What to do about a listing that the run didn't see cancelled, for the report and the terminal. */
export function listingLeft({ price, until, published, state, rent, id }: ListingLeft) {
  const trade = id ? ` ${rent ? "Listing" : "Trade"} ${id}.` : "";
  if (state === "bought") return `Somebody bought the LAND for ${price} MANA while it was listed.${trade}`;
  if (state === "rented") return `Somebody rented the LAND at ${price} MANA a day while it was listed. The Rentals contract holds it until the rental ends. Then the account has to claim it back.${trade}`;
  return `The LAND's ${rent ? "rental listing" : "listing"} at ${price} MANA${rent ? " a day" : ""} ${state === "open" && published ? "is still open" : "may still be open"}. Anyone can ${rent ? "rent" : "buy"} it until ${until}. ` +
    `Check it in the Shop and remove it by hand if it is still open.${trade}`;
}
export type RunRecord = UseCase & {
  measuring?: boolean;
  measurements?: import("./moments.mts").Measurement[];
  emailFailures?: string[];
  emailOffer?: { until: string; published: boolean };
  emailListing?: ListingLeft;
  emailGuard?: ReturnType<typeof import("./email-gate.mts").emailDiagnostics>;
  scenario: string;
  /** The testnet it runs on: Amoy, unless it says so. */
  on?: Testnet["name"];
  site: string;
  commit: string;
  startedAt: string;
  endedAt: string | null;
  windows: { name: string; role: string; address: string; filmedFrom?: number; video?: string; trace?: string }[];
  steps: StepRecord[];
  /** What it waits for: it went as far as it can without it. */
  blocked?: string;
  /** What the scenario leaves out or stands in for. */
  note?: string;
  /** Someone stopped it by hand, so its last step's error is only that. */
  stopped?: boolean;
  spend?: Spend[];
  restored?: Restored[];
  /** A run that may send nothing: every account's balance around it, and what moved or left it, if anything did. */
  unsent?: { balances: Balance[]; moved: string | null };
  /** What the wallets were asked once the last step was over, if anything was. */
  late?: string;
};

/** What one payer spent on gas, from the receipts; for the relay, also its whole balance around the run. */
export type Spend = { payer: string; gas: number | null; transactions: number; unresolved?: number; before?: number; after?: number };

/** `0x1234…abcd` for each address in `text`, no address of the tests' inbox, and no link of a card page. Transaction hashes stay whole; longer data, which can hold an address, is cut. */
export function maskAddresses(text: string): string {
  // Who has the link of a card page can open it. Playwright's errors name the page that they were on.
  // Another address can hold it encoded, once or more.
  return text.replace(/(https?(:|%(25)*3A)(\/|%(25)*2F){2})?checkout\.stripe\.com(\/|%(25)*2F)[^\s"'<>)\\]*/gi, "Stripe's card page").replace(/cs_(test|live)_\w+/g, "a card page").replace(/0x[0-9a-fA-F]{65,}/g, (data) => `${data.slice(0, 10)}…`).replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`).replace(/[\w.-]+(\+|%(25)*2B)[\w-]+(@|%(25)*40)[\w.-]+\w/gi, "<email>");
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** An error as a report may show it: viem's short form, since its long one prints the RPC's address and the raw call. */
export function plainError(e: unknown): string {
  const { shortMessage, message } = e as { shortMessage?: string; message?: string };
  return shortMessage ?? message ?? String(e);
}

const payerOf = (tx: Tx) => (tx.by.startsWith("the relay") ? "the relay" : tx.by.replace(/'s wallet$/, ""));
/** Each payer's gas over the run, `always` first and named even when it paid nothing. */
export function spendOf(run: { steps: Pick<StepRecord, "tx" | "unresolved">[] }, always: string[]): Spend[] {
  const spent = new Map<string, Spend>(always.map((payer) => [payer, { payer, gas: 0, transactions: 0 }]));
  for (const tx of run.steps.flatMap((s) => s.tx)) {
    const payer = payerOf(tx);
    const row = spent.get(payer) ?? { payer, gas: 0, transactions: 0 };
    spent.set(payer, { ...row, gas: row.gas === null || tx.fee === null ? null : row.gas + (tx.fee ?? 0), transactions: row.transactions + 1 });
  }
  for (const payer of run.steps.flatMap(step => step.unresolved ?? [])) {
    const row = spent.get(payer) ?? { payer, transactions: 0 };
    spent.set(payer, { ...row, gas: null, unresolved: (spent.get(payer)?.unresolved ?? 0) + 1 });
  }
  return [...spent.values()];
}
export const totalGas = (spend: Spend[]) => spend.reduce((sum, s) => sum + (s.gas ?? Infinity), 0);
export const testnetOf = ({ on }: Pick<RunRecord, "on">): Testnet => (on === "Sepolia" ? SEPOLIA : AMOY);
/** An amount of gas in its coin. Sepolia's is worth so little that four decimals would hide it. */
export const coins = (amount: number | null, { coin }: Pick<Testnet, "coin">) => amount === null || !Number.isFinite(amount) ? "unknown" : `${coin === "POL" ? amount.toFixed(4) : amount.toFixed(8)} ${coin}`;

export type Outcome = "passed" | "held" | "blocked" | "failed" | "unfinished";
/** Passed only when every planned step ran, and passed unless it is a side check. Held when it went as far as it could
 * without sending anything. */
export function outcome(run: RunRecord): Outcome {
  if (run.unsent?.moved || run.late) return "failed";
  if ((run.stopped ? run.steps.slice(0, -1) : run.steps).some((s) => !s.ok && !s.aside && !s.stopped && !(s.blocked && run.blocked))) return "failed";
  if (run.endedAt && run.steps.at(-1)?.stopped) return "held";
  // With no step, it broke before it could tell what it waits for.
  if (run.endedAt && run.blocked && run.steps.length) return "blocked";
  return run.endedAt && run.steps.length === run.planned.length ? "passed" : "unfinished";
}

export const asides = (run: RunRecord) => run.steps.filter((s) => s.aside && !s.ok);
const asidesFailed = (run: RunRecord) => (asides(run).length ? `, and ${asides(run).length === 1 ? "a side check" : `${asides(run).length} side checks`} failed` : "");

export const RESULT: Record<Outcome, string> = { passed: "Passed", held: "Stopped before sending", blocked: "Blocked", failed: "Failed", unfinished: "Not finished" };
export const TONE: Record<Outcome, string> = { passed: "ok", held: "held", blocked: "wait", failed: "bad", unfinished: "wait" };
function stepResult(s: StepRecord) {
  if (s.blocked) return { said: "Blocked", tone: "wait", mark: "!" };
  if (s.ok) return { said: "Passed", tone: "ok", mark: "✓" };
  if (s.stopped) return { said: "Stopped before sending", tone: "held", mark: "■" };
  if (s.aside) return { said: "Side check failed", tone: "wait", mark: "!" };
  return { said: "Failed", tone: "bad", mark: "✕" };
}
export const shown = (text: string) => escape(maskAddresses(text));
export const file = (path: string) => escape(path.split("/").map(encodeURIComponent).join("/"));
const txLink = (hash: Hex, { explorer }: Testnet) => `<a href="${explorer}/tx/${hash}" target="_blank" rel="noreferrer">${hash.slice(0, 10)}…${hash.slice(-6)}</a>`;
export const took = (run: RunRecord) => (run.endedAt ? duration(Date.parse(run.endedAt) - Date.parse(run.startedAt)) : "");
export const named = (c: Pick<UseCase, "uc" | "title">) => `${shown(c.uc)}. ${shown(c.title)}`;

const notRun = (steps: StepRecord[]) => (steps.at(-1)?.stopped || (steps.length && steps.every((s) => s.ok || s.aside)) ? "Not reached" : "Not run");
const PARTS: [Part, string][] = [["given", "Given"], ["when", "When"], ["then", "Then"], ["after", "Afterwards"]];
/** The use case with what became of each of its lines. `to`: where a step's evidence is, up to its number; none, no link. */
export function caseHtml(c: UseCase, steps: StepRecord[], to?: string): string {
  const mark = (tone: string, sign: string, said: string) => `<b class="${tone}" title="${said}" role="img" aria-label="${said}">${sign}</b>`;
  const line = ({ name }: { name: string }, n: number) => {
    const s = steps[n];
    if (!s) return `<li>${mark("soft", "–", notRun(steps))}<span>${shown(name)}</span></li>`;
    const { said, tone, mark: sign } = stepResult(s);
    const told = s.ok || s.stopped ? s.detail : s.error?.split("\n")[0];
    return `<li>${mark(tone, sign, said)}<span>${to === undefined ? shown(name) : `<a href="${to}${n + 1}">${shown(name)}</a>`}${told ? `<span class="soft">: ${shown(told)}</span>` : ""}</span></li>`;
  };
  const rows = PARTS.map(([part, title]) => {
    const lines = c.planned.flatMap((p, n) => (p.part === part ? [line(p, n)] : []));
    if (part === "then") lines.push(...(c.missing ?? []).map((m) => `<li>${mark("soft", "○", "Expected missing")}<span>${shown(m.what)}<span class="soft">: expected missing. ${shown(m.why)}</span></span></li>`));
    return lines.length ? `<dt>${title}</dt><dd><ul>${lines.join("")}</ul></dd>` : "";
  });
  return `<dl class="case">${rows.join("")}</dl>`;
}

/** Where a page keeps a run's files, and what the ids of its steps start with. `packed`: its pictures come in one file,
 * which the page's script reads (`packOf`). */
export type Place = { dir: string; id: string; packed?: boolean };

/** Whether a step is about this window: its actor names it, as in "A" or "A and B". The others are pictured too, and folded. */
export const acts = (s: Pick<StepRecord, "actor">, window: string) => s.actor.split(" and ").includes(window);

function stepHtml(s: StepRecord, index: number, filmed: boolean, at: Place, on: Testnet): string {
  const lines = [
    ...(s.permissions ? [`The Shop asked for ${s.permissions === 1 ? "a permission" : `${s.permissions} permissions`}`] : []),
    ...s.waits.map((w) => `Waited ${duration(w.ms)} for ${shown(w.what)}`),
    ...s.notes.map(shown),
    ...s.tx.map((t) => `Transaction ${txLink(t.hash, on)}, paid by ${shown(t.by)}${t.fee === undefined ? "" : `: ${coins(t.fee, on)}`}${t.gas ? `. It asked for ${t.gas.asked} gas and used ${t.gas.used}` : ""}`),
  ];
  const { said, tone } = stepResult(s);
  const heading = `${index + 1}. ${shown(s.name)}`;
  const shot = (x: Shot) => {
    const label = shown(x.caption ?? "at the end of the step");
    const src = file(at.dir + x.file);
    const [link, image] = at.packed ? [`href="#${at.id}${index + 1}" data-file="${file(x.file)}"`, ""] : [`href="${src}"`, `loading="lazy" src="${src}" `];
    // Both windows' pictures of one moment have the same number.
    return `<figure${acts(s, x.window) ? "" : " class=\"idle\""}><figcaption>${shown(x.window)}: ${label}</figcaption><a class="shot" ${link} data-n="${escape(x.file.split("-")[0]!)}" data-window="${shown(x.window)}" data-label="${label}"><img ${image}alt="${shown(x.window)}, ${heading}: ${label}"></a></figure>`;
  };
  const idle = [...new Set(s.shots.map((x) => x.window))].filter((w) => !acts(s, w)).map(shown);
  const others = idle.length ? `<button data-show="${idle.join(" and ")}${idle.length < 2 ? " too" : ""}">Show ${idle.join(" and ")}${idle.length < 2 ? " too" : ""}</button> ` : "";
  return `<section class="card${s.ok || s.aside || s.stopped || s.blocked ? "" : " no"}" id="${at.id}${index + 1}" data-step="${heading}" data-result="${said}" data-tone="${tone}">
<div class="head"><h2>${heading}</h2><span class="soft">${shown(s.actor)}</span><b class="${tone}">${said}</b><span class="t">${others}${filmed ? `<button data-at="${s.at}">Play from here</button> ` : ""}Step time ${duration(s.ms)}</span></div>
${s.detail ? `<p>${shown(s.detail)}</p>` : ""}${s.error ? `<pre>${shown(s.error)}</pre>` : ""}
${lines.length ? `<ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul>` : ""}
${s.shots.length ? `<div class="shots">${s.shots.map(shot).join("")}</div>` : ""}
</section>`;
}

function spendHtml(spend: Spend[], on: Testnet): string {
  const rows = spend.map((s) => `<tr><td>${shown(s.payer)}</td><td class="n">${coins(s.gas, on)}</td><td class="n">${s.transactions}${s.unresolved ? " + " + s.unresolved + " unknown" : ""}</td><td>${s.before !== undefined && s.after !== undefined ? `${s.before.toFixed(3)} to ${s.after.toFixed(3)} ${on.coin}` : ""}</td></tr>`);
  return `<div class="table"><table><tr><th>Gas paid by</th><th>${on.coin}</th><th>Transactions</th><th>Its balance over the run</th></tr>${rows.join("")}<tr><td><b>Total</b></td><td class="n"><b>${coins(totalGas(spend), on)}</b></td><td></td><td></td></tr></table></div>
<p class="soft">Each amount adds up this run's own receipts. The relay's balance also moves with anyone else's purchases.</p>`;
}

/** A run that may send nothing, with every balance around it. */
function unsentHtml({ balances, moved }: NonNullable<RunRecord["unsent"]>, { coin }: Testnet): string {
  const cell = ([was, is]: [string, string]) => `<td class="n">${shown(was === is ? is : `${was} to ${is}`)}</td>`;
  const rows = balances.map((b) => `<tr><td>${shown(b.who)}${b.note ? `<br><span class="soft">${shown(b.note)}</span>` : ""}</td>${cell(b.gas)}${cell(b.mana)}</tr>`);
  return `<p>${moved ? `<b class="bad">This run may send nothing</b>, and ${shown(moved)}` : `<b class="ok">0 ${coin} spent.</b> This run may send nothing, and every balance is the same after it.`}</p>
<div class="table"><table><tr><th>Account</th><th>${coin}</th><th>MANA</th></tr>${rows.join("")}</table></div>`;
}

/** Each window's video, and each step's place in them: a button there moves both to it. */
function videosHtml(run: RunRecord, at: Place): string {
  const filmed = run.windows.filter((w) => w.video);
  if (!filmed.length) return "";
  const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
  return `<section class="card videos"><h2>Videos</h2>
<div class="shots">${filmed.map((w) => `<figure><figcaption>${shown(w.name)}: ${shown(w.role)}</figcaption><video controls muted playsinline preload="${at.packed ? "none" : "metadata"}" data-from="${w.filmedFrom}" src="${file(at.dir + w.video!)}"></video></figure>`).join("")}</div>
<ol class="cues">${run.steps.map((s) => `<li><button data-at="${s.at}">${clock(Math.max(0, s.at - filmed[0]!.filmedFrom!))}</button> ${shown(s.name)}</li>`).join("")}</ol>
<p class="soft">A grey box covers each wallet address that a page writes whole, or that someone types in it. The test wallets answer from outside the browser, so no wallet window opens: a capture shows the page while it waits for one.</p></section>`;
}

/** What a run left: its videos, every step with its captures, the steps that did not run and the gas. */
export function evidenceHtml(run: RunRecord, at: Place): string {
  const left = run.planned.slice(run.steps.length);
  const filmed = run.windows.some((w) => w.video);
  return `${videosHtml(run, at)}
${restoredHtml(run.restored)}
${run.steps.map((s, n) => stepHtml(s, n, filmed, at, testnetOf(run))).join("\n")}
${left.length ? `<section class="card"><h2>${notRun(run.steps)}</h2><ul>${left.map((p) => `<li>${shown(p.name)}</li>`).join("")}</ul></section>` : ""}
${run.emailOffer ? `<section class="card no"><h2>Check My offers</h2><p>A 1 MANA offer ${run.emailOffer.published ? "is still open" : "may still be open"}. It expires at ${shown(run.emailOffer.until)}. Check it in the Shop and cancel it manually if still open.</p></section>` : ""}
${run.emailListing ? `<section class="card no"><h2>Check the LAND's listing</h2><p>${shown(listingLeft(run.emailListing))}</p></section>` : ""}
${run.emailFailures ? `<section class="card no"><h2>Final checks</h2><p>${shown(run.emailFailures.join(", "))}</p></section>` : ""}
${run.late ? `<section class="card no"><h2>After the last step</h2><p>The Shop asked for something that no step expects. ${shown(run.late)}</p></section>` : ""}
${run.unsent ? `<section class="card${run.unsent.moved ? " no" : ""}"><h2>Gas</h2>${unsentHtml(run.unsent, testnetOf(run))}</section>` : run.spend ? `<section class="card"><h2>Gas</h2>${spendHtml(run.spend, testnetOf(run))}</section>` : ""}`;
}

export function purchaseTable(m: import("./moments.mts").Measurement) {
  if (!m.moments.some(p => p.how.startsWith("B's buying tab"))) return "";
  const rows = m.moments.map(p => {
    const time = p.alreadyPublished ? "The server card was already there" : p.fromReceiptMs != null ? (p.fromReceiptMs / 1000).toFixed(3) + " s"
      : p.at === null ? "not seen" : "receipt unavailable";
    const shelf = p.fromMyItemsMs == null ? "—" : (p.fromMyItemsMs / 1000).toFixed(3) + " s";
    const state = p.reloaded ? p.reloadStatus ?? "reloaded" : "without reloading";
    return `<tr><td>${shown(p.how)}</td><td>${shown(p.name)}</td><td>${time}</td><td>${shelf}</td><td>${shown(state)}</td></tr>`;
  });
  return `<section class="card"><h2>After the purchase</h2><p>Time from the receipt includes the live token check before B opens My items. Time from pressing My items includes opening Lands for a LAND. The buying tab watches the list for up to 8 seconds.</p>
<div class="table"><table><tr><th>Tab and action</th><th>What appeared</th><th>From receipt</th><th>From pressing My items</th><th>Reload</th></tr>
${rows.join("")}</table></div></section>`;
}

export function visitorTable(visitor: import("./fresh-visitor.mts").Visitor): string {
  const time = visitor.fromReceiptMs === null ? "not seen in 6 minutes" : (visitor.fromReceiptMs / 1000).toFixed(1) + " s";
  return `<section class="card"><h2>Signed-out visitor</h2><p>Fresh loads in one tab. Precision about 5 seconds.</p>
<div class="table"><table><tr><th>From receipt to new owner and no Buy</th><th>Loads</th><th>Last wrong page</th></tr>
<tr><td>${time}</td><td>${visitor.loads}</td><td>${shown(visitor.lastWrong ?? "None")}</td></tr></table></div></section>`;
}

export function renderReport(run: RunRecord): string {
  const result = outcome(run);
  const traces = run.windows.filter((w) => w.trace);
  const at: Place = { dir: "", id: "step-" };
  return page(`${named(run)}: ${result}`, `<h1>${named(run)}</h1>
<p><b class="${TONE[result]}">${RESULT[result]}</b>: ${run.steps.filter((s) => s.ok).length} of ${run.planned.length} steps${asidesFailed(run)}</p>
${run.blocked ? `<p>Blocked: ${shown(run.blocked)}</p>` : ""}${run.note ? `<p class="soft">${shown(run.note)}</p>` : ""}
<div class="facts"><span><b>Site</b>${shown(run.site)}</span><span><b>Commit</b><code>${shown(run.commit.slice(0, 10))}</code></span><span><b>Started</b>${escape(run.startedAt)}</span><span><b>Case time</b>${took(run) || "not finished"}</span><span><b>Shop updates</b>${run.measuring ? (run.measurements?.length ?? 0) + " operations measured" : "not measured"}</span>${run.windows.map((w) => `<span><b>${shown(w.name)}</b>${shown(w.role)}, <code>${shown(w.address)}</code></span>`).join("")}</div>
<section class="card"><h2>Use case</h2>${caseHtml(run, run.steps, `#${at.id}`)}</section>
${(run.measurements ?? []).map(m => purchaseTable(m) + (m.visitor ? visitorTable(m.visitor) : "")).join("")}
<div data-case="${named(run)}">${evidenceHtml(run, at)}</div>
${traces.length ? `<section class="card"><h2>Traces</h2><ul>${traces.map((w) => `<li>${shown(w.name)}: <code>npx playwright-core show-trace ${shown(w.trace!)}</code></li>`).join("")}</ul>
<p class="soft">Do not share them: they record the page's requests, which carry the test wallets' session signatures. A window with a staged listing, offer or relay has none, since the signatures in it are real.</p></section>` : ""}`, { viewer: true });
}

export type Restored = Pick<StepRecord, "tx" | "unresolved"> & { on: Testnet["name"] };

export function restoredHtml(rows: Restored[] = []) {
  if (!rows.length) return "";
  const payments = rows.flatMap(row => {
    const on = testnetOf(row);
    return [
      ...row.tx.map(t => `<li>${shown(t.by)} on ${on.name} paid ${coins(t.fee ?? null, on)} for ${txLink(t.hash, on)}</li>`),
      ...(row.unresolved ?? []).map(name => `<li>${shown(name)} on ${on.name} submitted a permission change. The result and fee are unknown.</li>`),
    ];
  });
  return `<section class="card"><h2>Restoring permissions</h2><ul>${payments.join("")}</ul></section>`;
}

/** What several runs spent on gas, in each coin they used. */
const spentIn = (runs: RunRecord[], restored: Restored[] = []) =>
  [AMOY, SEPOLIA].flatMap((on) => {
    const there = runs.filter((r) => testnetOf(r) === on);
    const cleanup = restored.filter(row => row.on === on.name);
    const fees = totalGas(spendOf({ steps: cleanup }, []));
    return there.length || cleanup.length || on === AMOY ? [coins(there.reduce((sum, r) => sum + totalGas(r.spend ?? []), fees), on)] : [];
  }).join(" and ");

/** One scenario of a batch: one that ran, with its report's place, one that broke before it had a report, or one that waits for something. */
export type BatchRow = { run: RunRecord; report: string } | { of: UseCase; broke: string } | { of: UseCase; pending: string };

/** The page of a batch: every scenario with its result, and then each as a use case, with links to its report. */
export function renderIndex(batch: { restored?: Restored[]; site: string; commit: string; startedAt: string; rows: BatchRow[] }): string {
  const cases = batch.rows.map((r) => {
    if ("pending" in r) return { of: r.of, said: RESULT.blocked, tone: "wait", why: r.pending, steps: [], report: "" };
    if ("broke" in r) return { of: r.of, said: "Failed", tone: "bad", why: r.broke, steps: [], report: "" };
    const result = outcome(r.run);
    return { of: r.run, said: RESULT[result], tone: TONE[result], why: r.run.blocked ?? (asides(r.run).length ? "With a side check failed" : ""), steps: r.run.steps, report: file(r.report), run: r.run };
  });
  const said = Object.entries(RESULT).flatMap(([result, name]) => {
    const n = cases.filter((c) => c.said === name).length;
    return n ? [{ text: `${n} ${name.toLowerCase()}`, tone: TONE[result as Outcome] }] : [];
  });
  const id = (c: UseCase) => escape(c.uc.toLowerCase());
  const row = (c: (typeof cases)[number]) =>
    `<tr><td class="n">${shown(c.of.uc)}</td><td><a href="#${id(c.of)}">${shown(c.of.title)}</a>${c.why ? `<br><span class="soft">${shown(c.why)}</span>` : ""}</td><td><b class="${c.tone}">${c.said}</b></td><td class="n">${c.run ? `${c.steps.filter((s) => s.ok).length} of ${c.of.planned.length}` : ""}</td><td class="n">${c.run ? took(c.run) : ""}</td><td class="n">${c.run?.spend ? coins(totalGas(c.run.spend), testnetOf(c.run)) : ""}</td><td>${c.report ? `<a href="${c.report}">Report</a>` : ""}</td></tr>`;
  const card = (c: (typeof cases)[number]) =>
    `<section class="card${c.tone === "bad" ? " no" : ""}" id="${id(c.of)}"><div class="head"><h2>${c.report ? `<a href="${c.report}">${named(c.of)}</a>` : named(c.of)}</h2><b class="${c.tone}">${c.said}</b><span class="t">${c.run ? took(c.run) : ""}</span></div>${caseHtml(c.of, c.steps, c.report ? `${c.report}#step-` : undefined)}</section>`;
  return page(`Shop scenarios: ${said.map((r) => r.text).join(", ")}`, `<h1>Shop scenarios</h1>
<p>${said.map((r) => `<b class="${r.tone}">${r.text}</b>`).join(", ")}</p>
<div class="facts"><span><b>Site</b>${shown(batch.site)}</span><span><b>Commit</b><code>${shown(batch.commit.slice(0, 10))}</code></span><span><b>Started</b>${escape(batch.startedAt)}</span><span><b>Gas, everyone's</b>${spentIn(cases.flatMap((c) => c.run ?? []), batch.restored)}</span></div>
${restoredHtml(batch.restored)}
<section class="card"><div class="table"><table><tr><th>Case</th><th>Scenario</th><th>Result</th><th>Steps</th><th>Took</th><th>Gas</th><th></th></tr>${cases.map(row).join("")}</table></div></section>
${cases.map(card).join("\n")}`);
}
