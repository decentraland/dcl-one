import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Actor } from "./actor.mts";
import type { Asked } from "./asked.mts";
import { Evidence, Held, newFolder, runFolder, toldFrom, untraced, type Screen } from "./evidence.mts";
import { outcome, type RunRecord } from "./report.mts";

const root = mkdtempSync(join(tmpdir(), "shop-evidence-"));
after(() => rmSync(root, { recursive: true }));
const HASH = `0x${"12".repeat(32)}` as const;
const record = (planned: string[]): RunRecord => ({ scenario: "s", uc: "UC-00", title: "S", site: "https://testnet.example.com", commit: "0123456789", startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, planned: planned.map((name) => ({ name, part: "when" })), windows: [], steps: [] });

describe("runFolder", () => {
  it("is the local date and time, then the scenario", () => assert.equal(runFolder("cart", new Date(2026, 11, 28, 5, 7)), "2026-12-28-0507-cart"));
});

describe("newFolder", () => {
  it("never reuses a folder that exists", () => {
    const wanted = join(root, "runs", "2026-12-28-0507-cart");
    assert.deepEqual([newFolder(wanted), newFolder(wanted), newFolder(wanted)], [wanted, `${wanted}-2`, `${wanted}-3`]);
  });
});

describe("toldFrom", () => {
  it("tells a screen by its first new words", () => {
    const screen = (...words: string[]) => ({ words, state: "" });
    assert.equal(toldFrom(null, screen("Sell item", "Checking your item…")), "“Sell item”");
    assert.equal(toldFrom(screen("Sell item", "Price"), screen("Sell item", "Checking your item…")), "“Checking your item…”");
    assert.equal(toldFrom(screen("Sell item", "Sign"), screen("Sell item", "Sign")), "the dialog, at work");
  });
});

describe("Evidence", () => {
  const priced = (fee: number) => async (txs: { fee?: number }[]) => void txs.forEach((t) => (t.fee = fee));
  const spendy = (evidence: Evidence, name: string) => evidence.step(name, "Treasury", async (s) => s.sent(HASH, "the treasury"));

  it("prices each step's transactions and rewrites the report after it", async () => {
    const evidence = new Evidence(newFolder(join(root, "priced")), record(["one"]), priced(0.01), 0.2);
    await spendy(evidence, "one");
    assert.equal(evidence.run.steps[0]!.tx[0]!.fee, 0.01);
    assert.ok(existsSync(join(evidence.dir, "report.html")));
  });
  it("starts no further step once the run is over its gas limit", async () => {
    const evidence = new Evidence(newFolder(join(root, "limit")), record(["one", "two"]), priced(0.3), 0.2);
    await spendy(evidence, "one");
    await assert.rejects(spendy(evidence, "two"), /over its limit of 0.2/);
    assert.deepEqual(evidence.run.steps[1]!.tx, []);
  });
  it("still cleans up then, since what is left open costs more later", async () => {
    const cleans = { ...record(["one", "two"]), planned: [{ name: "one", part: "when" as const }, { name: "two", part: "after" as const }] };
    const evidence = new Evidence(newFolder(join(root, "limit-cleans")), cleans, priced(0.3), 0.2);
    await spendy(evidence, "one");
    await spendy(evidence, "two");
    assert.deepEqual(evidence.run.steps.map((s) => s.ok), [true, true]);
  });
  it("carries on after a step whose failure is its own, and still fails the run", async () => {
    const evidence = new Evidence(newFolder(join(root, "goes-on")), record(["one", "two"]), priced(0), 0.2);
    await evidence.step("one", "A", () => Promise.reject(new Error("no notification")), "goes on");
    await spendy(evidence, "two");
    assert.deepEqual(evidence.run.steps.map((s) => [s.ok, s.error]), [[false, "no notification"], [true, undefined]]);
    assert.equal(evidence.run.steps[0]!.aside, undefined);
    await assert.rejects(new Evidence(newFolder(join(root, "stops")), record(["one"]), priced(0), 0.2).step("one", "A", () => Promise.reject(new Error("no sale"))), /no sale/);
  });
  it("marks a side check, and carries on after its failure", async () => {
    const evidence = new Evidence(newFolder(join(root, "aside")), record(["one", "two"]), priced(0), 0.2);
    await evidence.step("one", "A", () => Promise.reject(new Error("too late")), "aside");
    await spendy(evidence, "two");
    assert.deepEqual(evidence.run.steps.map((s) => [s.ok, s.aside]), [[false, true], [true, undefined]]);
  });
  /** Two windows whose dialogs show what `shows` says, and that count their pictures. */
  const filmed = async (folder: string, shows: Record<string, string | null>) => {
    const run = record(["one"]);
    run.windows = ["A", "B"].map((name) => ({ name, role: "", address: "" }));
    const evidence = new Evidence(newFolder(join(root, folder)), run, priced(0), 0.2);
    const window = (name: string) =>
      ({
        name,
        relay: [],
        cut: [],
        filmedFrom: 0,
        wallet: { sent: [] },
        context: { tracing: { start: async () => {} } },
        page: {
          waitForLoadState: async () => {},
          waitForTimeout: async () => {},
          screenshot: async () => {},
          evaluate: async (): Promise<Screen> => (shows[name] ? { words: shows[name].split("|"), state: shows[name] } : null),
        },
      }) as unknown as Actor;
    const actors = [window("A"), window("B")];
    await evidence.film(actors);
    return { evidence, actors, told: () => run.steps[0]!.shots.map((s) => `${s.window}: ${s.caption ?? "the end"}`) };
  };
  it("pictures the window that acts on the way, and both at the end", async () => {
    const { evidence, told } = await filmed("acting", {});
    await evidence.step("one", "B", (s) => s.shot("the form"));
    assert.deepEqual(told(), ["B: the form", "A: the end", "B: the end"]);
  });
  it("pictures each screen of a dialog once, and a wait that comes back once more", async () => {
    const shows: Record<string, string | null> = {};
    const { evidence, told } = await filmed("screens", shows);
    await evidence.step("one", "A", async (s) => {
      for (const now of [null, "Buy|Checking", "Buy|Checking", "Buy|Approve", "Buy|Checking", "Buy|Approve", "Buy|Checking"]) {
        shows.A = now;
        await s.screen();
      }
    });
    assert.deepEqual(told(), ["A: “Buy”", "A: “Approve”", "A: “Checking”", "A: “Approve”", "A: the end", "B: the end"]);
  });
  it("leaves a screen the step awaits to the step, and one it has just pictured", async () => {
    const shows: Record<string, string | null> = { A: "Sell|Price" };
    const { evidence, told } = await filmed("awaited", shows);
    await evidence.step("one", "A", async (s) => {
      await s.screen({ first: () => ({ isVisible: async () => true }) } as never);
      await s.shot("the form");
      await s.screen();
    });
    assert.deepEqual(told(), ["A: the form", "A: the end", "B: the end"]);
  });
  it("pictures the window whose wallet is asked before it answers, during the step alone", async () => {
    const { evidence, actors, told } = await filmed("asked", {});
    await evidence.step("one", "A", async () => void (await actors[0]!.wallet.onAsked!("to sign a Trade")));
    assert.deepEqual(told(), ["A: the wallet is asked to sign a Trade", "A: the end", "B: the end"]);
    assert.equal(actors[0]!.wallet.onAsked, undefined);
  });
  /** A window whose wallet holds, and declined `what`. */
  const holding = async (folder: string) => {
    const f = await filmed(folder, {});
    f.actors[0]!.wallet.holds = true;
    return { ...f, decline: (what: string) => void (f.actors[0]!.wallet.held = { what }) };
  };
  const wantsBuy = (asked: Asked) => {
    if (asked.what !== "to buy") throw new Error(`it was asked ${asked.what}`);
    return "asked to buy";
  };
  it("ends a run at the step whose wallet declines what it was expected to be asked", async () => {
    const { evidence, decline } = await holding("held");
    let after = false;
    const stopped = evidence.step("one", "A", async (s) => {
      decline("to buy");
      await s.screen();
      after = true;
    }, "goes on", wantsBuy);
    await assert.rejects(stopped, Held);
    const [step] = evidence.run.steps;
    assert.deepEqual([after, step!.ok, step!.stopped, step!.detail, step!.error], [false, false, true, "asked to buy", undefined]);
    assert.equal(outcome({ ...evidence.run, endedAt: "later" }), "held");
  });
  it("ends its waits at once when the wallet declined", async () => {
    const { evidence, decline } = await holding("held-wait");
    await assert.rejects(evidence.step("one", "A", (s) => (decline("to buy"), s.wait("the receipt", async () => undefined, 60_000)), "ends", wantsBuy), Held);
    assert.equal(evidence.run.steps[0]!.stopped, true);
  });
  it("keeps what the page said once the wallet declined as a note, not as the step's failure", async () => {
    const { evidence, decline } = await holding("held-said");
    await assert.rejects(evidence.step("one", "A", async () => (decline("to buy"), Promise.reject(new Error("You cancelled"))), "ends", wantsBuy), Held);
    assert.deepEqual([evidence.run.steps[0]!.stopped, evidence.run.steps[0]!.notes], [true, ["Once the wallet declined: You cancelled"]]);
  });
  it("fails a run whose wallet is asked for something else, for something no step expects, or for nothing", async () => {
    const other = await holding("held-other");
    await assert.rejects(other.evidence.step("one", "A", async () => other.decline("to sell"), "ends", wantsBuy), /it was asked to sell/);
    const none = await holding("held-unexpected");
    await assert.rejects(none.evidence.step("one", "A", async () => none.decline("to buy")), /does not expect/);
    const quiet = await holding("held-never");
    await assert.rejects(quiet.evidence.step("one", "A", async () => {}, "ends", wantsBuy), /never asked/);
    for (const { evidence } of [other, none, quiet]) assert.deepEqual([evidence.run.steps[0]!.stopped, outcome(evidence.run)], [undefined, "failed"]);
  });
  it("fails a run whose page tried to send something all the same", async () => {
    const { evidence, actors, decline } = await holding("cut");
    await assert.rejects(evidence.step("one", "A", async () => (decline("to buy"), void actors[0]!.cut.push("/transactions")), "ends", wantsBuy), /cut off/);
    assert.equal(outcome(evidence.run), "failed");
  });
  describe("with wallets that send", () => {
    /** Asks a window's wallet as a page would, and says whether it agreed. */
    const asks = ({ wallet }: Actor, what: string) => {
      try {
        return (wallet.allows?.({ what }), "agreed");
      } catch (e) {
        Object.assign(wallet, { held: { what }, why: (e as Error).message });
        return "declined";
      }
    };
    it("goes past the place where others stop, once the wallet was asked for what the step expects", async () => {
      const { evidence, actors } = await filmed("sends", {});
      await evidence.step("one", "A", async () => asks(actors[0]!, "to buy"), "ends", wantsBuy);
      assert.deepEqual([evidence.run.steps[0]!.ok, evidence.run.steps[0]!.detail], [true, "agreed"]);
    });
    it("declines the same request twice, another one, and one that the other window makes", async () => {
      const cases: [string, (a: Actor[]) => string[], RegExp][] = [
        ["twice", ([a]) => [asks(a!, "to buy"), asks(a!, "to buy")], /asked to buy, which this step does not expect after the one before/],
        ["else", ([a]) => ["agreed", asks(a!, "to sell")], /it was asked to sell/],
        ["whose", ([, b]) => ["agreed", asks(b!, "to buy")], /asked to buy, which this step does not expect/],
      ];
      for (const [folder, act, why] of cases) {
        const { evidence, actors } = await filmed(folder, {});
        let said: string[] = [];
        await assert.rejects(evidence.step("one", "A", async () => void (said = act(actors)), "ends", wantsBuy), why);
        assert.deepEqual([said, evidence.run.steps[0]!.ok, evidence.run.steps[0]!.stopped], [["agreed", "declined"], false, undefined]);
      }
    });
    it("fails a step that asked for less than it takes, and lets one that sends by itself do it", async () => {
      const { evidence, actors } = await filmed("less", {});
      await assert.rejects(evidence.step("one", "A", async () => void asks(actors[0]!, "to buy"), "ends", wantsBuy, [wantsBuy, wantsBuy]), /wasn't asked for 1 of the 2/);
      const free = await filmed("any", {});
      await free.evidence.step("one", "A", async () => [1, 2].map(() => asks(free.actors[0]!, "to tidy up")).join(), "ends", undefined, "any");
      assert.equal(free.evidence.run.steps[0]!.detail, "agreed,agreed");
    });
    it("forgets what the wallet declined when the next step starts", async () => {
      const { evidence, actors } = await filmed("next", {});
      evidence.run.planned.push({ name: "two", part: "after" });
      await assert.rejects(evidence.step("one", "A", async () => void asks(actors[0]!, "to sell")), /does not expect/);
      await evidence.step("two", "A", (s) => s.wait("nothing", async () => "tidy", 1000));
      assert.equal(evidence.run.steps[1]!.ok, true);
    });
  });
  it("moves a step that has to run anyway to the front of what is left", async () => {
    const evidence = new Evidence(newFolder(join(root, "goes-to")), record(["one", "two", "tidy"]), priced(0), 0.2);
    await assert.rejects(evidence.step("one", "A", () => Promise.reject(new Error("no sale"))));
    evidence.goTo("tidy");
    await spendy(evidence, "tidy");
    assert.deepEqual(evidence.run.planned.map((p) => p.name), ["one", "tidy", "two"]);
    assert.throws(() => evidence.goTo("one"), /not planned/);
  });
  it("keeps no trace of a window that was shown what a key signed for real", async () => {
    const { evidence, actors } = await filmed("traces", {});
    const kept: string[] = [];
    for (const a of actors) Object.assign(a, { context: { tracing: { stop: async (o?: { path: string }) => void kept.push(`${a.name}: ${o ? "kept" : "dropped"}`) }, close: async () => {} }, page: { video: () => null } });
    untraced.add(actors[0]!.page);
    await evidence.close(() => {});
    assert.deepEqual([kept, evidence.run.windows.map((w) => w.trace)], [["A: dropped", "B: kept"], [undefined, "trace-B.zip"]]);
  });
  it("refuses a step out of the planned order", async () => {
    const evidence = new Evidence(newFolder(join(root, "order")), record(["one", "two"]), priced(0), 0.2);
    await assert.rejects(spendy(evidence, "two"), /not the next planned step/);
  });
});
