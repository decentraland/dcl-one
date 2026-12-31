// Every batch of runs on one page, to host as one folder: the latest in full, and the earlier ones folded under it.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { page } from "./page.mts";
import { restoredHtml, type Restored, asides, caseHtml, evidenceHtml, file, named, outcome, RESULT, shown, TONE, took, type BatchRow, type RunRecord, type UseCase } from "./report.mts";

type Ran = { run: RunRecord; folder: string };
type Row = Ran | { of: UseCase; broke: string } | { of: UseCase; pending: string };
/** `id`: its folder's name, which starts with its date and time. `note`: what a reader must know of it before opening it. */
export type Batch = { restored?: Restored[]; id: string; site: string; commit: string; startedAt: string; note?: string; rows: Row[] };

/** What batch.json keeps: a run by its folder, whose own run.json has the rest. */
export const batchRecord = (batch: { restored?: Restored[]; site: string; commit: string; startedAt: string; rows: BatchRow[] }) => ({
  ...batch,
  rows: batch.rows.map((r) => ("run" in r ? { folder: basename(dirname(r.report)) } : r)),
});

/** A run from when they were all on Amoy, which called its gas `pol`. */
const withGas = (run: RunRecord): RunRecord => {
  const gas = <T extends { gas: unknown }>(row: T): T => ("pol" in row ? { ...row, gas: row.pol } : row);
  return { ...run, ...(run.spend ? { spend: run.spend.map(gas) } : {}), ...(run.unsent ? { unsent: { ...run.unsent, balances: run.unsent.balances.map(gas) } } : {}) };
};

/** The batches in a folder of runs, newest first. A run started on its own is a batch of one. */
export function batchesIn(runs: string): Batch[] {
  const read = <T,>(path: string) => JSON.parse(readFileSync(join(runs, path), "utf8")) as T;
  const runIn = (folder: string) => {
    if (!folder || [".", ".."].includes(folder) || basename(folder) !== folder) throw new Error(`“${folder}” is not the name of a folder of runs`);
    return withGas(read<RunRecord>(`${folder}/run.json`));
  };
  const folders = readdirSync(runs);
  const has = (name: string) => folders.filter((f) => existsSync(join(runs, f, name)));
  const batches = has("batch.json").map((id): Batch => {
    const kept = read<ReturnType<typeof batchRecord>>(`${id}/batch.json`);
    return { ...kept, id, rows: kept.rows.map((r) => ("folder" in r ? { folder: r.folder, run: runIn(r.folder) } : r)) };
  });
  const taken = new Set(batches.flatMap((b) => b.rows.flatMap((r) => ("folder" in r ? [r.folder] : []))));
  const alone = has("run.json").filter((f) => !taken.has(f)).map((folder): Batch => {
    const run = runIn(folder);
    return { id: folder, site: run.site, commit: run.commit, startedAt: run.startedAt, rows: [{ run, folder }] };
  });
  return [...batches, ...alone].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

const WITH_PICTURES = 10;
/** A run as the page keeps it, with the files it shows: every one of the latest batch, the pictures of the last ten and the
 * videos of those that did not pass, and the use case alone of an older one. */
export function kept({ run, folder }: Ran, age: number): { run: RunRecord; folder: string; evidence: boolean; pictures: string[]; videos: string[] } {
  const evidence = age < WITH_PICTURES;
  const filmed = evidence && (age === 0 || !["passed", "held", "blocked"].includes(outcome(run)));
  const own = (name: string, kind: RegExp) => {
    if (basename(name) !== name || !kind.test(name)) throw new Error(`${name} is not a picture or a video of ${folder}`);
    return name;
  };
  const steps = run.steps.map((s) => ({ ...s, shots: evidence ? s.shots.map((x) => ({ ...x, file: own(x.file, /\.png$/) })) : [] }));
  const windows = run.windows.map(({ trace: _, video, ...w }) => (filmed && video ? { ...w, video: own(video, /\.webm$/) } : w));
  return {
    folder,
    evidence,
    run: { ...run, steps, windows },
    pictures: [...new Set(steps.flatMap((s) => s.shots.map((x) => x.file)))],
    videos: windows.flatMap((w) => ("video" in w && w.video ? [w.video] : [])),
  };
}

/** The one file with a run's pictures, and what is in it: its path, and each picture as WebP in base64 by its name. A host
 * takes one file of a run better than fifty, and a script, unlike a fetch, also reads it from a folder on disk. */
export const packPath = (folder: string) => `runs/${folder}/captures.js`;
export const packOf = (folder: string, pictures: Record<string, string>) => `captures(${JSON.stringify(packPath(folder))}, ${JSON.stringify(pictures, null, 1)});\n`;

/** Whether two folders are the same, or one is inside the other. */
export const overlap = (a: string, b: string) => [relative(a, b), relative(b, a)].some((way) => !way.startsWith("..") && !isAbsolute(way));

/** Where a path really leads, through every link on the way. What isn't there yet is where it would be made. */
export const realPlace = (path: string): string => (existsSync(path) || dirname(path) === path ? realpathSync(path) : join(realPlace(dirname(path)), basename(path)));

/** Throws at a link in `path`'s place or anywhere in it: what is read, written or deleted through one is somewhere else. */
export function noLinks(path: string): void {
  const own = lstatSync(path, { throwIfNoEntry: false });
  const link = own?.isSymbolicLink() ? path : own?.isDirectory() ? readdirSync(path, { recursive: true, withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => join(e.parentPath, e.name))[0] : undefined;
  if (link) throw new Error(`${link} is a link, and the page is made only from what is in the folder of runs, and only in its own folder`);
}

/** Whether a folder has the evidence of a run in it, at any depth. The pages made here have none of its run.json. */
export const holdsRuns = (folder: string) => existsSync(folder) && readdirSync(folder, { recursive: true }).some((f) => basename(String(f)) === "run.json");

/** Whether a run's file of pictures is missing, or was made while the run went on: its run.json is last saved when it ends. */
export const packMissing = (pack: string, run: string) => !existsSync(pack) || statSync(pack).mtimeMs < statSync(run).mtimeMs;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const of = (r: Row): UseCase => ("run" in r ? r.run : r.of);
/** A result, as the filter's buttons and the rows name it. */
const keyOf = (result: string) => result.toLowerCase().replaceAll(" ", "-");
const said = (r: Row) => ("run" in r ? { said: RESULT[outcome(r.run)], tone: TONE[outcome(r.run)] } : "pending" in r ? { said: RESULT.blocked, tone: "wait" } : { said: "Failed", tone: "bad" });

/** `open`: also its steps, which loads its pictures. `grouped`: under its use case's name, folded unless it failed. */
function rowHtml(r: Row, age: number, { open = false, grouped = false } = {}): string {
  const { said: result, tone } = said(r);
  const { uc, title } = of(r);
  const start = `<details class="card uc${tone === "bad" ? " no" : ""}"${grouped ? ` id="${file(uc)}" data-result="${keyOf(result)}"` : ""}${!grouped || tone === "bad" ? " open" : ""}`;
  const head = `<div class="head"><h3>${grouped ? named({ uc, title: variantOf(title) }) : named({ uc, title })}</h3><b class="${tone}">${result}</b><span class="t">${"run" in r ? took(r.run) : ""}</span></div>`;
  if (!("run" in r)) return `${start}><summary>${head}</summary><p class="soft">${shown("pending" in r ? r.pending : r.broke)}</p>${caseHtml(r.of, [])}</details>`;
  const { run, folder, evidence, pictures, videos } = kept(r, age);
  const at = { dir: `runs/${folder}/`, id: `${folder}-step-`, packed: true };
  return `${start} data-case="${named(run)}"><summary>${head}</summary>${run.blocked ? `<p>Blocked: ${shown(run.blocked)}</p>` : ""}${run.note ? `<p class="soft">${shown(run.note)}</p>` : ""}${caseHtml(run, run.steps, evidence ? `#${file(at.id)}` : undefined)}
${evidence ? `<details class="steps" data-captures="${file(packPath(folder))}"${open || tone === "bad" ? " open" : ""}><summary>${videos.length ? "Videos and every step" : "Every step"}, ${plural(pictures.length, "capture")}</summary>${evidenceHtml(run, at)}</details>` : ""}</details>`;
}

/** From this many on, a batch goes by use case and starts folded: every variant open would load every picture at once. */
const GROUPED_FROM = 20;
const useCaseTitle = (title: string) => title.split(": ")[0]!;
const variantOf = (title: string) => title.replace(/^[^:]*: (.)/, (_, first: string) => first.toUpperCase());

/** The variants of each use case together, with buttons for those with one result. */
function groupedHtml(rows: Row[]): string {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const uc = of(r).uc.replace(/[a-z]$/, "");
    groups.set(uc, [...(groups.get(uc) ?? []), r]);
  }
  return [...groups].map(([uc, own]) => `<details class="card group" open><summary><div class="head"><h3>${named({ uc, title: useCaseTitle(of(own[0]!).title) })}</h3><span>${countsHtml(own)}</span></div></summary>${own.map((r) => rowHtml(r, 0, { grouped: true })).join("\n")}</details>`).join("\n");
}
function filterHtml(rows: Row[]): string {
  const results = [...new Set(rows.map((r) => said(r).said))];
  const button = (key: string, text: string, n: number) => `<button data-only="${key}" aria-pressed="${key === ""}">${text} (${n})</button>`;
  return [button("", "All", rows.length), ...results.map((text) => button(keyOf(text), text, rows.filter((r) => said(r).said === text).length))].join(" ");
}

/** `4 passed, 1 pending` and so on, with only what there is. */
function countsHtml(rows: Row[]): string {
  const tally = (tone: string, text: string, n: number) => (n ? [`<b class="${tone}">${n} ${text}</b>`] : []);
  const results = rows.map((r) => said(r).said);
  const count = (what: string) => results.filter((r) => r === what).length;
  const ran = rows.flatMap((r) => ("run" in r ? [r.run] : []));
  return [
    ...tally("ok", "passed", count("Passed")),
    ...tally("held", "stopped before sending", count(RESULT.held)),
    ...tally("bad", "failed", count("Failed")),
    ...tally("wait", "not finished", count("Not finished")),
    ...tally("wait", "blocked", count(RESULT.blocked)),
    ...tally("wait", "with a side check failed", ran.filter((r) => asides(r).length).length),
    ...tally("soft", "expected missing", ran.reduce((sum, r) => sum + (r.missing?.length ?? 0), 0)),
  ].join(", ");
}

const when = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const ABOUT = "Results of end-to-end tests of a shop, run on a test site: each use case as Given, When and Then with its result, the videos of both windows, and every step with its captures, which open in a viewer. Earlier runs are folded at the bottom.";

/** The batches as the page shows them: the one named `top` in full, or else the newest, and the others after it. */
export function inOrder(batches: Batch[], top?: string): Batch[] {
  const first = top === undefined ? batches[0] : batches.find((b) => b.id === top);
  if (!first) throw new Error(top === undefined ? "no runs to show" : `no batch named ${top}`);
  return [first, ...batches.filter((b) => b !== first)];
}

/** `batches` in the page's order. `note`: a line for the reader. `catalogue`: the page beside it with every use case.
 * The page loads nothing but the files `kept` names. */
export function renderHistory(batches: Batch[], { note = "", catalogue = "" } = {}): string {
  const [first, ...past] = batches;
  if (!first) throw new Error("no runs to show");
  const newest = past.every((b) => b.startedAt <= first.startedAt);
  const marks = (b: Batch) => b.rows.map((r) => `<span class="${said(r).tone}">${shown(of(r).uc)} ${said(r).said.toLowerCase()}</span>`).join("");
  const row = (b: Batch, age: number) => `<details class="card past" id="${file(b.id)}"><summary><div class="head"><h3>${when(b.startedAt)}</h3><code>${shown(b.commit.slice(0, 10))}</code><span>${countsHtml(b.rows)}</span></div><div class="marks">${b.note ? `<b>${shown(b.note)}</b>` : ""}${marks(b)}</div></summary>
${age >= WITH_PICTURES ? `<p class="soft">Only the results are kept of a batch this old.</p>` : ""}${restoredHtml(b.restored)}${b.rows.map((r) => rowHtml(r, age)).join("\n")}</details>`;
  return page("Shop scenarios", `<h1>Shop scenarios</h1>
<p>${countsHtml(first.rows)}</p>
${catalogue ? `<p><a href="${file(catalogue)}">Every use case, with its result</a></p>` : ""}${note ? `<p class="soft">${shown(note)}</p>` : ""}
<div class="facts"><span><b>${newest ? "Latest run" : "Run"}</b>${when(first.startedAt)}</span><span><b>Site</b>${shown(first.site)}</span><span><b>Commit</b><code>${shown(first.commit.slice(0, 10))}</code></span></div>
<p class="folds"><button data-fold="open">Expand all</button> <button data-fold="close">Collapse all</button></p>
${restoredHtml(first.restored)}
${first.rows.length < GROUPED_FROM ? first.rows.map((r) => rowHtml(r, 0, { open: true })).join("\n") : `<p class="folds" role="group" aria-label="Which variants to show">${filterHtml(first.rows)}</p>
<div class="latest">${groupedHtml(first.rows)}</div>`}
<h2 class="earlier">${newest ? "Earlier runs" : "Other runs, newest first"}</h2>
${past.length ? past.map((b, n) => row(b, n + 1)).join("\n") : `<p class="soft">None yet.</p>`}`, { viewer: true, about: ABOUT });
}
