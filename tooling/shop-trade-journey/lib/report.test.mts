import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Hex } from "viem";
import { duration, maskAddresses, outcome, plainError, renderIndex, renderReport, shown, spendOf, type RunRecord, type StepRecord, type UseCase } from "./report.mts";

const HASH = `0x${"12".repeat(32)}` as Hex;
const ADDRESS = `0x${"ab".repeat(20)}`;
const step = (over: Partial<StepRecord> = {}): StepRecord => ({ name: "A lists it", actor: "A", at: Date.parse("2026-01-01T00:00:10.000Z"), permissions: 0, ok: true, ms: 1500, waits: [], notes: [], tx: [], shots: [], ...over });
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  scenario: "resale-mana", uc: "UC-01", title: "Resale paid in MANA", site: "https://testnet.example.com", commit: "0123456789abcdef", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:05.000Z",
  planned: [{ name: "A lists it", part: "when" }], windows: [{ name: "A", role: "seller", address: ADDRESS, filmedFrom: Date.parse("2026-01-01T00:00:01.000Z"), video: "video-A.webm", trace: "trace-A.zip" }], steps: [step()], ...over,
});

const PLANNED: UseCase["planned"] = [{ name: "A lists it", part: "when" }, { name: "B owns it", part: "then" }];

describe("maskAddresses", () => {
  it("masks an address and keeps a transaction hash", () => assert.equal(maskAddresses(`${ADDRESS} sent ${HASH}`), `0xabab…abab sent ${HASH}`));
  it("cuts call data, which can hold an address", () => assert.equal(maskAddresses(`data: 0x70a08231${"0".repeat(24)}${ADDRESS.slice(2)}`), "data: 0x70a08231…"));
  it("cuts the link of a card page, also inside a run's record", () => {
    const says = `navigated to "https://checkout.stripe.com/c/pay/cs_test_a1B2#frag" (cs_test_a1B2)`;
    assert.equal(maskAddresses(says), `navigated to "Stripe's card page" (a card page)`);
    assert.deepEqual(JSON.parse(maskAddresses(JSON.stringify({ error: says }))), { error: maskAddresses(says) });
  });
  it("cuts one that another address holds encoded, and the inbox in it", () => {
    const [link, mail] = ["https://checkout.stripe.com/c/pay/cs_test_a1B2?for=1&x=2#frag", "tests+buyer@example.com"];
    for (const encoded of [encodeURIComponent, (t: string) => encodeURIComponent(encodeURIComponent(t))]) {
      const says = `went to "https://shop.example/back?to=${encoded(link)}" and "https://shop.example/?email=${encoded(mail)}"`;
      const masked = maskAddresses(says);
      assert.equal(masked, `went to "https://shop.example/back?to=Stripe's card page" and "https://shop.example/?email=<email>"`);
      assert.deepEqual(JSON.parse(maskAddresses(JSON.stringify({ error: says }))), { error: masked });
      assert.doesNotMatch(shown(`<a href="${says}">`), /stripe|a1B2|buyer|example\.com/);
    }
  });
});

describe("plainError", () => {
  it("keeps viem's short form, without the RPC's address or the raw call", () =>
    assert.equal(plainError(Object.assign(new Error("HTTP request failed.\nURL: https://rpc.example.com/secret"), { shortMessage: "HTTP request failed." })), "HTTP request failed."));
  it("keeps any other error's message", () => assert.equal(plainError(new Error("the dialog never came")), "the dialog never came"));
});

describe("spendOf", () => {
  const steps = [
    step({ tx: [{ hash: HASH, by: "the relay, for A", fee: 0.03 }, { hash: HASH, by: "A's wallet", fee: 0.01 }] }),
    step({ tx: [{ hash: HASH, by: "the relay, for B", fee: 0.02 }, { hash: HASH, by: "the treasury" }] }),
  ];
  it("adds up each payer's gas, the relay's for whoever asked it", () =>
    assert.deepEqual(spendOf({ steps }, []), [{ payer: "the relay", gas: 0.05, transactions: 2 }, { payer: "A", gas: 0.01, transactions: 1 }, { payer: "the treasury", gas: 0, transactions: 1 }]));
  it("names a payer that spent nothing when it is always shown", () => assert.deepEqual(spendOf({ steps: [] }, ["the treasury"]), [{ payer: "the treasury", gas: 0, transactions: 0 }]));
});

describe("duration", () => {
  it("reads as milliseconds, seconds or minutes", () => assert.deepEqual([duration(420), duration(1500), duration(65_000)], ["420 ms", "1.5 s", "1 min 5 s"]));
});

describe("outcome", () => {
  it("passes only when every planned step ran and passed", () => assert.equal(outcome(run()), "passed"));
  it("fails with a failed step", () => assert.equal(outcome(run({ steps: [step({ ok: false })] })), "failed"));
  it("passes with a failed side check, and says so", () => {
    const aside = run({ steps: [step({ ok: false, aside: true, error: "too late" })] });
    assert.equal(outcome(aside), "passed");
    assert.match(renderReport(aside), /0 of 1 steps, and a side check failed/);
    assert.match(renderIndex({ site: aside.site, commit: aside.commit, startedAt: aside.startedAt, rows: [{ run: aside, report: "r.html" }] }), />1 passed<.*With a side check failed.*title="Side check failed".*A lists it<\/a><span class="soft">: too late/s);
  });
  it("fails when something moved in a run that may send nothing, whatever its steps did", () => {
    const moved = { unsent: { balances: [], moved: "A went from 1 to 0.9 POL" } };
    assert.equal(outcome(run(moved)), "failed");
    assert.equal(outcome(run({ ...moved, steps: [step({ ok: false, stopped: true })] })), "failed");
    assert.equal(outcome(run({ unsent: { balances: [], moved: null } })), "passed");
  });
  it("is unfinished while a planned step has not run", () => assert.equal(outcome(run({ planned: PLANNED })), "unfinished"));
  it("is unfinished when someone stopped it, unless a step before had failed", () => {
    const cut = { planned: [...PLANNED, ...PLANNED], endedAt: null, stopped: true };
    assert.equal(outcome(run({ ...cut, steps: [step(), step({ ok: false, error: "Page crashed" })] })), "unfinished");
    assert.equal(outcome(run({ ...cut, steps: [step({ ok: false }), step({ ok: false })] })), "failed");
  });
  it("is blocked at the step that waits, and unfinished when it broke before its first", () => {
    assert.equal(outcome(run({ blocked: "an inbox", planned: PLANNED })), "blocked");
    assert.equal(outcome(run({ blocked: "an inbox", planned: PLANNED, steps: [] })), "unfinished");
  });
  it("is unfinished before the run ends", () => assert.equal(outcome(run({ endedAt: null })), "unfinished"));
});

describe("renderReport", () => {
  const html = renderReport(run({
    planned: PLANNED,
    missing: [{ what: "The creator is notified", why: "Not on a testnet" }],
    steps: [step({ ok: false, error: `<b>refused</b> for ${ADDRESS}`, tx: [{ hash: HASH, by: "A's wallet" }], waits: [{ what: "the listing", ms: 2000 }], shots: [{ window: "A", file: "01 a.png" }] })],
  }));
  it("links each transaction to Amoy's explorer", () => assert.ok(html.includes(`https://amoy.polygonscan.com/tx/${HASH}`)));
  it("never shows a whole wallet address", () => assert.ok(!html.includes(ADDRESS)));
  it("says who paid each transaction, and what everyone paid", () => {
    const paid = renderReport(run({ steps: [step({ tx: [{ hash: HASH, by: "the relay, for A", fee: 0.0316 }] })], spend: [{ payer: "the relay", gas: 0.0316, transactions: 1, before: 0.95, after: 0.918 }, { payer: "the treasury", gas: 0.0133, transactions: 4 }] }));
    assert.ok(paid.includes("paid by the relay, for A: 0.0316 POL"));
    assert.ok(paid.includes("0.950 to 0.918 POL"));
    assert.ok(paid.includes("<b>0.0449 POL</b>"));
  });
  it("gives each step its place in the videos", () => {
    const [videos, steps] = [html.indexOf('class="card videos"'), html.indexOf('id="step-1"')];
    assert.ok(videos > 0 && videos < steps);
    assert.match(html, /data-from="1767225601000"/);
    assert.match(html, /<button data-at="1767225610000">0:09<\/button> A lists it/);
  });
  it("shows step and total time even with observations disabled", () => {
    for (const measuring of [true, false]) {
      const html = renderReport(run({ startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:05Z", steps: [step()], measuring }));
      assert.match(html, /Case time<\/b>5\.0 s/);
      assert.match(html, /Step time 1\.5 s/);
      assert.equal(html.includes("not measured"), !measuring);
    }
  });
  it("says when the Shop asked for a permission", () => assert.match(renderReport(run({ steps: [step({ permissions: 1 })] })), /The Shop asked for a permission/));
  it("opens with the use case, each line with its result", () => {
    assert.match(html, /<h1>UC-01\. Resale paid in MANA<\/h1>/);
    assert.match(html, /<dt>When<\/dt><dd><ul><li><b class="bad" title="Failed"[^>]*>✕<\/b><span><a href="#step-1">A lists it/);
    assert.match(html, /<dt>Then<\/dt><dd><ul><li><b class="soft" title="Not run"[^>]*>–<\/b><span>B owns it.*title="Expected missing".*The creator is notified/s);
  });
  it("gives the viewer each capture's place, window, label and step", () => {
    assert.match(html, /data-step="1\. A lists it" data-result="Failed" data-tone="bad"/);
    assert.match(html, /<a class="shot" href="01%20a\.png" data-n="01 a\.png" data-window="A" data-label="at the end of the step">/);
    assert.ok(html.includes('id="viewer"'));
  });
  it("shows the window that acts, and the other one only when asked", () => {
    const shots = [{ window: "A", file: "01-A.png" }, { window: "B", file: "01-B.png" }];
    const seen = (actor: string) => {
      const drawn = renderReport(run({ steps: [step({ actor, shots })] }));
      return [...drawn.matchAll(/<figure( class="idle")?><figcaption>(A|B): at/g)].filter((m) => !m[1]).map((m) => m[2]).join() + (drawn.match(/<button data-show="[^"]*">([^<]*)/)?.[1] ?? "");
    };
    assert.deepEqual(["A", "B", "A and B", "Chain"].map(seen), ["AShow B too", "BShow A too", "A,B", "Show A and B"]);
  });
  it("loads nothing from another host", () => assert.doesNotMatch(html, /(src|poster)="(https?:)?\/\/|<link|@import|url\(/));
  it("escapes what a page said", () => assert.ok(html.includes("&#60;b&#62;refused") && !html.includes("<b>refused")));
  it("names the wait, the picture, the video and the steps that did not run", () => {
    assert.ok(html.includes("Waited 2.0 s for the listing"));
    assert.ok(html.includes('src="01%20a.png"'));
    assert.ok(html.includes('src="video-A.webm"'));
    assert.ok(/Not run<\/h2><ul><li>B owns it/.test(html));
  });
});

describe("renderIndex", () => {
  const failed = run({ title: "Offer accepted", steps: [step({ ok: false, error: "no offer\nstack" })], spend: [{ payer: "the relay", gas: 0.05, transactions: 2 }] });
  const html = renderIndex({ site: "https://testnet.example.com", commit: "0123456789abcdef", startedAt: "2026-01-01T00:00:00.000Z", rows: [{ run: run(), report: "../a run/report.html" }, { run: failed, report: "../b/report.html" }, { of: { uc: "UC-03", title: "With Credits", planned: PLANNED }, pending: "no test Credits yet" }, { of: { uc: "UC-04", title: "The cart", planned: PLANNED }, broke: "the site did not answer" }] });
  it("counts each result by its name", () => {
    assert.match(html, /<title>Shop scenarios: 1 passed, 1 blocked, 2 failed</);
    assert.match(html, /<b class="ok">1 passed<\/b>, <b class="wait">1 blocked<\/b>, <b class="bad">2 failed<\/b>/);
    const held = run({ steps: [step({ ok: false, stopped: true })] });
    assert.match(renderIndex({ site: held.site, commit: held.commit, startedAt: held.startedAt, rows: [{ run: held, report: "r.html" }] }), /<title>Shop scenarios: 1 stopped before sending</);
  });
  it("shows each scenario as a use case, run or not", () => {
    assert.equal(html.match(/<dt>When<\/dt>/g)?.length, 4);
    assert.match(html, /<a href="#uc-03">With Credits<\/a>/);
    assert.match(html, /href="\.\.\/b\/report\.html#step-1"/);
  });
  it("links each report", () => assert.ok(html.includes('href="../a%20run/report.html"') && html.includes('href="../b/report.html"')));
  it("says why one failed and why one waits", () => assert.ok(/A lists it<\/a><span class="soft">: no offer<\/span>/.test(html) && html.includes("no test Credits yet") && html.includes("the site did not answer")));
});

describe("a run on Sepolia", () => {
  const there = run({ on: "Sepolia", steps: [step({ tx: [{ hash: HASH, by: "A", fee: 0.00001234 }] })], spend: [{ payer: "A", gas: 0.00001234, transactions: 1 }] });
  it("links its transactions to that testnet's explorer, and counts its gas in ETH", () => {
    const html = renderReport(there);
    assert.ok(html.includes(`https://sepolia.etherscan.io/tx/${HASH}`) && !html.includes("polygonscan"));
    assert.ok(html.includes("0.00001234 ETH") && !/\d POL/.test(html));
  });
  it("is added up apart from the ones on Amoy", () => {
    const html = renderIndex({ site: there.site, commit: there.commit, startedAt: there.startedAt, rows: [{ run: there, report: "a.html" }, { run: run({ spend: [{ payer: "the relay", gas: 0.05, transactions: 2 }] }), report: "b.html" }] });
    assert.ok(html.includes("0.00001234 ETH") && html.includes("0.0500 POL"));
  });
});

it("counts each batch permission restoration on its own network and keeps unknown costs unknown", () => {
  const prior = run({ spend: [{ payer: "A", transactions: 1, gas: 0.02 }] });
  const base = { site: prior.site, commit: prior.commit, startedAt: prior.startedAt, rows: [{ run: prior, report: "r.html" }] };
  const restoration = { on: "Amoy" as const, tx: [{ hash: HASH, by: "A", fee: 0.014 }], unresolved: [] };
  const paid = renderIndex({ ...base, restored: [restoration] });
  assert.ok(paid.includes("0.0340 POL") && paid.includes("/tx/" + HASH));
  const pending = renderIndex({ ...base, restored: [restoration, { on: "Sepolia", tx: [], unresolved: ["B"] }] });
  assert.match(pending, /0\.0340 POL and unknown/);
  const unread = renderIndex({ ...base, restored: [{ ...restoration, tx: [{ hash: HASH, by: "A", fee: null }] }] });
  assert.match(unread, /Gas, everyone's<\/b>unknown/);
});
