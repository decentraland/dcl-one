import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { batchesIn, batchRecord, holdsRuns, inOrder, kept, noLinks, overlap, packMissing, packOf, realPlace, renderHistory, type Batch } from "./history.mts";
import { RESULT, type RunRecord } from "./report.mts";

const run = (day: number, ok = true): RunRecord => ({
  scenario: "resale-mana", uc: "UC-01", title: "Resale", site: "https://testnet.example.com", commit: "0123456789abcdef", startedAt: `2026-01-${String(day).padStart(2, "0")}T10:00:00.000Z`, endedAt: `2026-01-${String(day).padStart(2, "0")}T10:01:00.000Z`,
  planned: [{ name: "A lists it", part: "when" }], missing: [{ what: "The creator is notified", why: "Not on a testnet" }],
  windows: [{ name: "A", role: "seller", address: "0xabab…abab", filmedFrom: 0, video: "video-A.webm", trace: "trace-A.zip" }],
  steps: [{ name: "A lists it", actor: "A", at: 0, permissions: 0, ok, ms: 5, ...(ok ? {} : { error: "refused" }), waits: [], notes: [], tx: [], shots: [{ window: "A", file: "01-A.png" }] }],
});
const alone = (day: number, ok?: boolean): Batch => ({ id: `day-${day}`, ...run(day, ok), rows: [{ folder: `day-${day}`, run: run(day, ok) }] });
const names = (day: number, ok: boolean, age: number) => {
  const { pictures, videos } = kept({ run: run(day, ok), folder: "r" }, age);
  return [...pictures, ...videos];
};

describe("what the page keeps of a run", () => {
  it("everything of the latest", () => assert.deepEqual(names(1, true, 0), ["01-A.png", "video-A.webm"]));
  it("the pictures of one before it, and its videos if it failed", () => {
    assert.deepEqual(names(1, true, 9), ["01-A.png"]);
    assert.deepEqual(names(1, false, 9), ["01-A.png", "video-A.webm"]);
  });
  it("the pictures by name, in a file that calls the page's own function", () => {
    let got: unknown[] = [];
    new Function("captures", packOf("r", { "01-A.png": "YQ==" }))((...a: unknown[]) => (got = a));
    assert.deepEqual(got, ["runs/r/captures.js", { "01-A.png": "YQ==" }]);
  });
  it("no file of an old one", () => assert.deepEqual(names(1, false, 10), []));
  it("never the trace, or a file from elsewhere", () => {
    assert.ok(!JSON.stringify(kept({ run: run(1), folder: "r" }, 0)).includes("trace"));
    const odd = run(1);
    odd.steps[0]!.shots[0]!.file = "../env.png";
    assert.throws(() => kept({ run: odd, folder: "r" }, 0), /is not a picture or a video of r/);
  });
});

describe("the page of every batch", () => {
  const html = renderHistory([alone(12), ...Array.from({ length: 11 }, (_, n) => alone(11 - n, n !== 0))]);
  const [top, history] = html.split("Earlier runs</h2>") as [string, string];
  it("opens the latest and folds the others, newest first", () => {
    assert.match(top, /<details class="steps"[^>]* open>/);
    assert.equal(history.match(/<details class="card past"/g)?.length, 11);
    assert.doesNotMatch(history, /<details class="card past"[^>]* open/);
    assert.ok(history.indexOf("2026-01-11") < history.indexOf("2026-01-10"));
  });
  it("folds each use case to its name, its result and how long it took", () => {
    assert.match(top, /<button data-fold="open">Expand all<\/button> <button data-fold="close">Collapse all<\/button>/);
    assert.match(top, /<details class="card uc" open data-case="UC-01\. Resale"><summary><div class="head"><h3>UC-01\. Resale<\/h3><b class="ok">Passed<\/b><span class="t">1 min 0 s<\/span><\/div><\/summary>/);
  });
  it("shows a batch's note before it is opened", () => assert.match(renderHistory([alone(2), { ...alone(1), note: "Example <1>" }]), /<b>Example &#60;1&#62;<\/b>.*<\/summary>/s));
  it("says what each batch gave", () => assert.match(history, /2026-01-11 10:00 UTC<\/h3><code>0123456789<\/code><span><b class="bad">1 failed<\/b>, <b class="soft">1 expected missing/));
  it("shows the pictures of the last ten and the videos of the latest and the failed", () => {
    assert.equal(html.match(/data-captures="runs\/day-\d+\/captures.js"/g)?.length, 10);
    assert.equal(html.match(/data-file="01-A.png"[^>]*><img alt/g)?.length, 10);
    assert.equal(html.match(/<video /g)?.length, 2);
    assert.equal(history.match(/Only the results are kept/g)?.length, 2);
  });
  it("gives every step its own place", () => assert.equal(new Set(html.match(/id="day-\d+-step-1"/g)).size, 10));
  it("shows in full the one asked for, with the newer ones among the others", () => {
    const pinned = renderHistory(inOrder([alone(3), alone(2), alone(1)], "day-1"), { note: "Old <numbers>", catalogue: "catalogue.html" });
    const [first, others] = pinned.split("Other runs, newest first</h2>") as [string, string];
    assert.match(first, /<a href="catalogue.html">.*Old &#60;numbers&#62;.*<b>Run<\/b>2026-01-01/s);
    assert.ok(others.indexOf("2026-01-03") < others.indexOf("2026-01-02"));
    assert.throws(() => inOrder([alone(1)], "day-9"), /no batch named day-9/);
  });
  it("puts the variants of a long batch under their use case, folded unless they failed", () => {
    const rows = Array.from({ length: 24 }, (_, n) => {
      const id = `UC-0${1 + Math.floor(n / 12)}${String.fromCharCode(97 + (n % 12))}`;
      return { folder: `run-${n}`, run: { ...run(1, n !== 3), uc: id, title: `Buy: variant ${id}` } };
    });
    const long = renderHistory([{ ...alone(1), rows }]);
    assert.deepEqual(long.match(/<details class="card group" open><summary><div class="head"><h3>[^<]*/g)?.map((x) => x.split("<h3>")[1]), ["UC-01. Buy", "UC-02. Buy"]);
    assert.match(long, /<details class="card uc" id="UC-01a" data-result="passed" data-case="UC-01a\. Buy: variant UC-01a"><summary><div class="head"><h3>UC-01a\. Variant UC-01a</);
    assert.match(long, /<details class="card uc no" id="UC-01d" data-result="failed" open/);
    assert.equal(long.match(/<details class="steps"[^>]* open>/g)?.length, 1);
    assert.match(long, /<button data-only="" aria-pressed="true">All \(24\)<\/button> <button data-only="passed" aria-pressed="false">Passed \(23\)<\/button> <button data-only="failed" aria-pressed="false">Failed \(1\)</);
  });
  it("tells the blocked from the unfinished, and has a rule for each result", () => {
    const rows = [...Array.from({ length: 19 }, (_, n) => ({ of: { uc: `UC-1${n}`, title: "T: t", planned: [] }, pending: "an inbox" })), { folder: "r", run: { ...run(1), endedAt: null } }];
    const long = renderHistory([{ ...alone(1), rows }]);
    assert.match(long, />Blocked \(19\)<\/button> <button data-only="not-finished" aria-pressed="false">Not finished \(1\)</);
    for (const result of Object.values(RESULT)) assert.ok(long.includes(`[data-only=${result.toLowerCase().replaceAll(" ", "-")}] .uc:not(`), result);
  });
  it("loads nothing from another host", () => assert.doesNotMatch(html, /src="(https?:)?\/\/|<link|@import/));
});

describe("overlap", () => {
  it("tells folders inside one another from ones side by side", () => {
    assert.deepEqual([["/a/runs", "/a/runs"], ["/a", "/a/runs"], ["/a/runs/x", "/a/runs"], ["/a/runs", "/a/runs-page/runs"], ["/a/runs", "/b"]].map(([x, y]) => overlap(x!, y!)), [true, true, true, false, false]);
  });
  it("sees through a link, also for a folder that isn't made yet", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-links-"));
    try {
      const [runs, to] = [join(dir, "all"), join(dir, "page")];
      mkdirSync(runs);
      mkdirSync(to);
      symlinkSync(runs, join(to, "runs"));
      symlinkSync(to, join(dir, "same-page"));
      assert.equal(overlap(runs, join(to, "runs")), false);
      assert.equal(overlap(realPlace(runs), realPlace(join(to, "runs"))), true);
      assert.equal(realPlace(join(dir, "same-page", "not", "yet")), join(realpathSync(to), "not", "yet"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("holdsRuns", () => {
  it("tells a folder with someone's runs from a page made here, and from none", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-runs-"));
    try {
      const at = (...path: string[]) => join(dir, ...path);
      mkdirSync(at("page", "2026-01-01-resale"), { recursive: true });
      writeFileSync(at("page", "2026-01-01-resale", "captures.js"), "");
      mkdirSync(at("other", "2026-01-01-resale"), { recursive: true });
      writeFileSync(at("other", "2026-01-01-resale", "run.json"), "{}");
      assert.deepEqual(["none", "page", "other", "."].map((f) => holdsRuns(at(f))), [false, false, true, true]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("packMissing", () => {
  it("is so for one that isn't there, or that was made before its run was last saved", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-packs-"));
    try {
      const [pack, saved] = [join(dir, "captures.js"), join(dir, "run.json")];
      writeFileSync(saved, "{}");
      assert.equal(packMissing(pack, saved), true);
      writeFileSync(pack, "");
      utimesSync(saved, 1000, 1000);
      utimesSync(pack, 1001, 1001);
      assert.equal(packMissing(pack, saved), false);
      utimesSync(saved, 1002, 1002);
      assert.equal(packMissing(pack, saved), true);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("batchesIn", () => {
  it("takes a batch with its runs, and a run started on its own as one", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-"));
    const put = (path: string, value: unknown) => (mkdirSync(join(dir, path, ".."), { recursive: true }), writeFileSync(join(dir, path), JSON.stringify(value)));
    try {
      put("a/run.json", run(1));
      put("b/run.json", run(2));
      put("all/batch.json", batchRecord({ site: "s", commit: "c", startedAt: "2026-01-01T09:00:00.000Z", rows: [{ run: run(1), report: "../a/report.html" }, { of: { uc: "UC-02", title: "T", planned: [] }, pending: "later" }] }));
      const [newest, batch] = batchesIn(dir);
      assert.equal(newest?.id, "b");
      assert.deepEqual(batch?.rows.map((r) => ("folder" in r ? r.folder : "pending" in r ? r.pending : "")), ["a", "later"]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("noLinks", () => {
  it("lets go on only where nothing leads out of the folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-out-"));
    try {
      const at = (...path: string[]) => join(dir, ...path);
      for (const f of ["page/runs/a", "mine", "real"]) mkdirSync(at(f), { recursive: true });
      writeFileSync(at("mine", "kept.txt"), "");
      for (const f of ["page/runs", "page/index.html", "real"]) noLinks(at(f));
      symlinkSync(at("mine"), at("page", "runs", "a", "deep"));
      symlinkSync(at("mine"), at("linked"));
      symlinkSync(at("mine", "kept.txt"), at("page", "index.html"));
      for (const [f, link] of [["page/runs", "deep"], ["linked", "linked"], ["page/index.html", "index.html"]] as const) assert.throws(() => noLinks(at(f)), new RegExp(`${link} is a link`));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("the folder of a batch's run", () => {
  it("is one of the folder of runs, by its plain name", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-names-"));
    try {
      mkdirSync(join(dir, "runs", "all"), { recursive: true });
      mkdirSync(join(dir, "outside"));
      writeFileSync(join(dir, "outside", "run.json"), JSON.stringify(run(1)));
      writeFileSync(join(dir, "run.json"), JSON.stringify(run(1)));
      for (const folder of ["../outside", "..", ".", "", "all/../../outside"]) {
        writeFileSync(join(dir, "runs", "all", "batch.json"), JSON.stringify({ site: "s", commit: "c", startedAt: "2026-01-01T09:00:00.000Z", rows: [{ folder }] }));
        assert.throws(() => batchesIn(join(dir, "runs")), /is not the name of a folder of runs/, folder);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("a run from when all of them were on Amoy", () => {
  it("still says what it cost, under the name it kept that", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "history-")));
    try {
      const old = { ...run(3), spend: [{ payer: "the relay", pol: 0.05, transactions: 2 }], unsent: { moved: null, balances: [{ who: "A", pol: ["1", "1"], mana: ["2", "2"] }] } };
      mkdirSync(join(root, "old"));
      writeFileSync(join(root, "old", "run.json"), JSON.stringify(old));
      const [batch] = batchesIn(root);
      const { run: read } = batch!.rows[0] as { run: RunRecord };
      assert.deepEqual([read.spend, read.unsent!.balances], [[{ payer: "the relay", pol: 0.05, gas: 0.05, transactions: 2 }], [{ who: "A", pol: ["1", "1"], gas: ["1", "1"], mana: ["2", "2"] }]]);
      assert.match(renderHistory([batch!]), /0 POL spent/);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});
