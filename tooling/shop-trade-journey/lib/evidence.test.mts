import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { allSent, matchedMint, type Actor } from "./actor.mts";
import type { Asked } from "./asked.mts";
import { CASES } from "./cases.mts";
import { paidByTenant, paidPhase, rentalRun } from "./email-rental.mts";
import { COVER_ADDRESSES, purchasePictures, Evidence, Held, newFolder, pictured, shopMessage, runFolder, toldFrom, untraced, Waiting, type Screen } from "./evidence.mts";
import { outcome, renderReport, spendOf, totalGas, type RunRecord } from "./report.mts";
import { answer, testnetWallet, type Wanted } from "./wallet.mts";

const root = mkdtempSync(join(tmpdir(), "shop-evidence-"));
after(() => rmSync(root, { recursive: true }));
const HASH = `0x${"12".repeat(32)}` as const;
const record = (planned: string[]): RunRecord => ({ scenario: "s", uc: "UC-00", title: "S", site: "https://testnet.example.com", commit: "0123456789", startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, planned: planned.map((name) => ({ name, part: "when" })), windows: [], steps: [] });

describe("COVER_ADDRESSES", () => {
  const whole = new RegExp(/const whole = \/(.*)\/;/.exec(COVER_ADDRESSES)![1]!);
  it("covers a whole address of a wallet or of the tests' inbox", () => {
    for (const text of [`to 0x${"a1".repeat(20)}`, "tests+buyer@example.com", "for <tests+a+b-1@example.com>.", `${"x".repeat(300)}+tag@example.com`]) assert.ok(whole.test(text), text);
    for (const text of [`0x${"0".repeat(40)}`, "0xa1a1…a1a1", "1 + 2 @ 3", "tests@example.com"]) assert.ok(!whole.test(text), text);
  });
  it("covers a signature, including compact values without a prefix", () => {
    assert.ok(whole.test("ab".repeat(64)));
    assert.ok(whole.test("0x" + "ef".repeat(65)));
  });
  it("reads a long text with no spaces at once", () => {
    const from = performance.now();
    assert.ok(!whole.test("ab+/".repeat(12_500)));
    assert.ok(performance.now() - from < 1000);
  });
});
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
  const priced = (fee: number) => async (txs: { fee?: number | null }[]) => void txs.forEach((t) => (t.fee = fee));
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
  it("goes on after a rent that cost more than the email account may spend, as B pays for it", async () => {
    const rent = paidPhase(CASES.find(s => s.id === "UC-30c")!, "rent");
    const limit = paidByTenant(rent, true, 0.0016, rentalRun(), { sent: [], submissions: 0 } as never);
    const evidence = new Evidence(newFolder(join(root, "limit-rent")), { ...record(["one", "two"]), on: "Sepolia" as const }, priced(0.00217), limit);
    await spendy(evidence, "one");
    await spendy(evidence, "two");
    assert.ok(evidence.run.steps[1]!.ok);
  });
  it("says that limit in the coin of its testnet", async () => {
    const evidence = new Evidence(newFolder(join(root, "limit-sepolia")), { ...record(["one", "two"]), on: "Sepolia" as const }, priced(0.03), 0.02);
    await spendy(evidence, "one");
    await assert.rejects(spendy(evidence, "two"), /already spent 0.03000000 ETH on gas, over its limit of 0.02/);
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
  it("ends blocked, and not failed, when the site isn't there yet, whatever the step does on a failure", async () => {
    const waited = async (name: string, before: () => Promise<void>) => {
      const evidence = new Evidence(newFolder(join(root, name)), record(["one", "two", "three"]), priced(0), 0.2);
      await evidence.step("one", "A", before, "goes on");
      await assert.rejects(evidence.step("two", "A", () => Promise.reject(new Waiting("read up to block 7")), "goes on"), Waiting);
      const run = { ...evidence.run, endedAt: "2026-12-29T10:00:00.000Z" };
      return [outcome(run), run.blocked, run.steps.length];
    };
    assert.deepEqual(await waited("waiting", async () => {}), ["blocked", "read up to block 7", 2]);
    assert.deepEqual(await waited("waiting-failed", () => Promise.reject(new Error("no sale"))), ["failed", "read up to block 7", 2]);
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
        wallet: { sent: [], wanted: [] },
        context: { tracing: { start: async () => {} } },
        page: {
          waitForLoadState: async () => {},
          waitForTimeout: async () => {},
          screenshot: async () => Buffer.of(),
          evaluate: async (): Promise<Screen> => (shows[name] ? { words: shows[name].split("|"), state: shows[name] } : null),
        },
      }) as unknown as Actor;
    const actors = [window("A"), window("B")];
    await evidence.film(actors);
    return { evidence, actors, told: () => run.steps[0]!.shots.map((s) => `${s.window}: ${s.caption ?? "the end"}`) };
  };
  it("keeps the console journey's two wallets and relay in one private file", async () => {
    const { recordJourney } = await import("./evidence.mts");
    const { actors } = await filmed("console", {});
    const file = join(root, "transactions.json");
    recordJourney(file, actors);
    const tx = () => JSON.parse(readFileSync(file, "utf8")).tx;
    const undo = actors[0]!.wallet.onDispatched!(HASH, "wallet");
    assert.deepEqual(tx(), [{ hash: HASH, by: "A" }]);
    undo();
    assert.deepEqual(tx(), []);
    actors[1]!.wallet.onDispatched!(HASH, "relay");
    actors[1]!.wallet.onDispatched!(HASH, "relay");
    assert.deepEqual(tx(), [{ hash: HASH, by: "the relay, for B" }]);
  });
  it("saves an isolated relay timeout immediately and leaves the fee unknown", async () => {
    const { forwarding } = await import("./actor.mts");
    const { evidence, actors } = await filmed("forwarded-timeout", {});
    for (const actor of actors) {
      actor.relayed = [];
      Object.assign(actor.context, { tracing: { stop: async () => {} }, close: async () => {} });
      Object.assign(actor.page, { video: () => null });
    }
    const saved = () => (JSON.parse(readFileSync(join(evidence.dir, "run.json"), "utf8")) as RunRecord).steps[0]!;
    await evidence.step("one", "A", async () => {
      forwarding(actors[0]!)(504, { message: "transaction " + HASH + " may have been broadcast: private details" });
      assert.ok(saved().notes.some(line => line.includes(HASH) && /unconfirmed/i.test(line)));
    });
    await evidence.close(() => {});
    assert.deepEqual(saved().tx, []);
    assert.deepEqual(saved().unresolved, ["the relay"]);
    assert.equal(totalGas(spendOf(evidence.run, [])), Infinity);
    assert.doesNotMatch(JSON.stringify(saved()), /private details/);
  });
  it("saves a hash during the step, retracts a definite refusal and counts a repeated hash once", async () => {
    const { evidence } = await filmed("checkpoint", {});
    const saved = () => (JSON.parse(readFileSync(join(evidence.dir, "run.json"), "utf8")) as RunRecord).steps[0]!.tx;
    await evidence.step("one", "A", async s => {
      const undo = s.dispatched(HASH, "the treasury");
      assert.deepEqual(saved(), [{ hash: HASH, by: "the treasury" }]);
      undo();
      assert.deepEqual(saved(), []);
      s.sent(HASH, "the relay, for A");
      s.sent(HASH, "the relay, for A");
      assert.deepEqual(saved(), [{ hash: HASH, by: "the relay, for A" }]);
    });
    assert.equal(saved().length, 1);
  });
  it("stops a dialog or a probe at the first cut and names the refused request", async () => {
    for (const kind of ["screen", "wait"]) {
      const { actors, evidence } = await filmed("refused-" + kind, {});
      let continued = false;
      await assert.rejects(evidence.step("one", "A", async s => {
        actors[0]!.cut.push("c.thirdweb.com/other (deny)");
        if (kind === "screen") await s.screen();
        else await s.wait("the wallet", async () => { continued = true; return true; }, 500);
        continued = true;
      }), /c\.thirdweb\.com\/other \(deny\)/);
      assert.equal(continued, false);
    }
  });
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
  it("leaves a credit that the site gave before out of the step", async () => {
    const { evidence, actors } = await filmed("credits", {});
    actors[0]!.wallet.credits = [Promise.resolve(null)];
    await evidence.step("one", "A", async () => assert.deepEqual(actors[0]!.wallet.credits, []));
    assert.equal(evidence.run.steps[0]!.ok, true);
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
    return { ...f, decline: (what: string) => void f.actors[0]!.wallet.wanted.push({ asked: { what }, declined: true, answered: Promise.resolve() }) };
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
  it("fails a run whose page asks for the same again once the wallet declined, unless the step takes both", async () => {
    const again = await holding("held-again");
    await assert.rejects(again.evidence.step("one", "A", async () => (again.decline("to buy"), again.decline("to buy")), "ends", wantsBuy), /asked to buy, which this step does not expect after the one before/);
    assert.deepEqual([again.evidence.run.steps[0]!.stopped, outcome(again.evidence.run)], [undefined, "failed"]);
    const both = await holding("held-both");
    await assert.rejects(both.evidence.step("one", "A", async () => (both.decline("to buy"), both.decline("to buy")), "ends", wantsBuy, [wantsBuy, wantsBuy]), Held);
    assert.equal(both.evidence.run.steps[0]!.stopped, true);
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
  it("only keeps exact known Shop dialog sentences", () => {
    for (const text of ["It was stopped before anything was sent. Nothing was charged.", "We couldn't check this offer. Try again in a moment."]) {
      assert.equal(shopMessage("the Shop said: " + text), text);
      assert.equal(shopMessage(text + " secret"), "email-dialog");
    }
  });
  it("pictures a press in the Shop, and leaves no file or note of one on a login, an email or a page that moves on", async () => {
    const { actors } = await filmed("presses", {});
    const dir = newFolder(join(root, "presses-private"));
    const run = record(["one"]);
    run.emailGuard = { aborted: [], denied: [], refused: [] };
    run.windows = actors.map(a => ({ name: a.name, address: "", role: "" }));
    let surface = "shop", pictures = 0;
    class Button {
      page() { return a.page; }
      async waitFor() {}
      async isEnabled() { return true; }
      async scrollIntoViewIfNeeded() {}
      async boundingBox() { return { x: 10, y: 20, width: 100, height: 40 }; }
      async click() {}
    }
    const a = actors[0]!, button = new Button();
    for (const each of actors) {
      Object.assign(each.context, { tracing: { start: () => {}, stop: async () => {} }, close: async () => {} });
      Object.assign(each.page, {
        url: () => run.site + (surface === "login" ? "/auth/login" : "/shop"),
        evaluate: async () => surface !== "email",
        screenshot: async () => { pictures++; if (surface === "moves on") surface = "email"; return Buffer.from("shop"); },
        locator: () => button, viewportSize: () => ({ width: 1440, height: 900 }), video: () => null,
      });
    }
    const evidence = new Evidence(dir, run, priced(0), 0.2);
    await evidence.film(actors);
    await evidence.step("one", "A", async () => {
      for (const next of ["login", "email", "moves on", "shop"]) {
        surface = next;
        await button.click();
      }
    });
    const step = run.steps[0]!, pressed = step.shots.filter(x => x.press);
    assert.deepEqual(pressed.map(x => [x.window, x.press]), [["A", { x: 10, y: 20, width: 100, height: 40 }]]);
    assert.deepEqual(step.notes, []);
    assert.equal(readdirSync(dir).filter(f => f.endsWith(".png")).length, step.shots.length);
    assert.ok(pictures >= 2);
  });
  it("pictures A and B in the Shop and excludes login and private screens on success and failure", async () => {
    for (const fail of [true, false]) {
      const { actors } = await filmed("fixture-" + fail, {});
      const dir = newFolder(join(root, "private-" + fail));
      const run = record(["one"]);
      run.emailGuard = { aborted: [], denied: [], refused: [] };
      const pictures: string[] = [];
      let surface = "login";
      run.windows = actors.map(a => ({ name: a.name, address: "", role: "" }));
      const evidence = new Evidence(dir, run, priced(0), 0.2);
      let captured = false;
      const marker = "sensitive-marker";
      const logs: unknown[] = [];
      const log = console.log;
      for (const a of actors) {
        Object.assign(a.context, { tracing: { start: () => { captured = true; }, stop: async (o: unknown) => { if (o) captured = true; } }, close: async () => {} });
        Object.assign(a.page, {
          url: () => run.site + (surface === "login" ? "/auth/login" : "/shop"),
          evaluate: async () => surface !== "private",
          screenshot: async () => { pictures.push(a.name + "-" + surface); return Buffer.from("shop"); },
          video: () => null,
        });
      }
      try {
        console.log = (...args) => { logs.push(args); };
        await evidence.film(actors);
        const work = evidence.step("one", "B", async s => {
          s.note("A reviewed the offer");
          await s.shot("login");
          surface = "private";
          await s.shot("private");
          surface = "shop";
          if (fail) throw new Error(marker);
          return "A sees its offer";
        });
        if (fail) await assert.rejects(work);
        else await work;
        await evidence.close(r => { if (fail) r.late = marker; });
      } finally { console.log = log; }
      assert.equal(captured, false);
      assert.ok(!JSON.stringify(logs).includes(marker));
      assert.deepEqual(pictures.sort(), ["A-shop", "B-shop"]);
      assert.equal(run.steps[0]!.shots.length, 2);
      assert.ok(run.steps[0]!.notes.includes("A reviewed the offer"));
      if (!fail) assert.equal(run.steps[0]!.detail, "A sees its offer");
      assert.ok(!readdirSync(dir).some(f => /zip|webm/.test(f)));
      for (const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir, file), "utf8").includes(marker));
    }
  });
  it("begins no trace of a window that is to have none", async () => {
    const { evidence, actors } = await filmed("no-trace", {});
    const begun: string[] = [];
    for (const a of actors) Object.assign(a.context, { tracing: { start: async () => void begun.push(a.name) } });
    untraced.add(actors[0]!.page);
    await evidence.film(actors);
    assert.deepEqual(begun, ["B"]);
  });
  describe("with something the wallet is asked and no step expects", () => {
    const typed = (chainId: number) => ({ domain: { name: "Any", version: "1", chainId, verifyingContract: "0x0000000000000000000000000000000000000001" }, types: { Note: [{ name: "text", type: "string" }] }, primaryType: "Note", message: { text: "any" } });
    /** A window with the real test wallet, which holds, and a page that asks it to sign for a chain, and waits for nothing. */
    const asking = async (folder: string, holds = true) => {
      const { evidence, actors } = await filmed(folder, {});
      const wallet = testnetWallet({ key: `0x${"11".repeat(32)}`, holds });
      actors[0]!.wallet = wallet;
      await evidence.film(actors);
      for (const a of actors) Object.assign(a.context, { tracing: { stop: async () => {} }, close: async () => {} });
      for (const a of actors) Object.assign(a.page, { video: () => null });
      return { evidence, actors, asks: (chainId = 80002) => void answer(wallet, { method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed(chainId))] }) };
    };
    const ended = async (evidence: Evidence) => {
      await evidence.close(() => {});
      return [outcome(evidence.run), evidence.run.late];
    };
    it("fails the step that ends while the request is on its way", async () => {
      const { evidence, asks } = await asking("on-its-way");
      await assert.rejects(evidence.step("one", "A", async () => asks()), /the wallet was asked to sign a Note for .*, which this step does not expect/);
      assert.deepEqual(await ended(evidence), ["failed", undefined]);
    });
    it("fails the step whose last picture is being taken when it comes", async () => {
      const { evidence, actors, asks } = await asking("last-picture");
      let asked = false;
      actors[0]!.page.screenshot = async () => (asked ||= (asks(), true), Buffer.of());
      await assert.rejects(evidence.step("one", "A", async () => {}), /does not expect/);
      assert.deepEqual(await ended(evidence), ["failed", undefined]);
    });
    it("retains the reconciliation instruction when a wallet request arrives after the last step", async () => {
      const { mkdirSync } = await import("node:fs");
      const { evidence, actors, asks } = await asking("reconcile-late");
      await evidence.step("one", "A", async () => {});
      const temp = join(evidence.dir, "run.json.tmp");
      mkdirSync(temp);
      assert.throws(() => actors[0]!.wallet.onDispatched!(HASH, "relay"));
      rmSync(temp, { recursive: true });
      actors[1]!.drainPayments = async () => { actors[1]!.cut.push("refused call"); };
      asks();
      await ended(evidence);
      const saved = JSON.parse(readFileSync(join(evidence.dir, "run.json"), "utf8")) as RunRecord;
      assert.ok(saved.late?.includes("Reconcile " + HASH));
      assert.match(saved.late!, /Unexpected payment request during checkout.*refused call/);
      assert.match(saved.late!, /A's wallet: it was asked/);
      assert.ok(renderReport(saved).includes("Reconcile " + HASH));
    });
    it("fails the run when it comes after the last step, and says so in the report", async () => {
      const { evidence, asks } = await asking("after-the-last");
      await evidence.step("one", "A", async () => {});
      asks();
      const [result, late] = await ended(evidence);
      assert.equal(result, "failed");
      assert.match(late!, /^A's wallet: it was asked to sign a Note for /);
      assert.match(renderReport(evidence.run), /After the last step<\/h2><p>The Shop asked for something that no step expects\. A/);
    });
    it("fails the step for one that the wallet refuses as it is", async () => {
      const { evidence, asks } = await asking("another-chain");
      await assert.rejects(evidence.step("one", "A", async () => asks(137), "ends", (asked) => asked.what), /asked for what it never does: chain 137 is not a testnet/);
      assert.deepEqual(await ended(evidence), ["failed", undefined]);
    });
    it("fails the next step when it comes between two, whatever that one expects, and agrees to nothing there", async () => {
      for (const holds of [true, false]) {
        const { evidence, actors, asks } = await asking(`between-${holds}`, holds);
        evidence.run.planned.push({ name: "two", part: "then" });
        await evidence.step("one", "A", async () => {}, "ends", undefined, "any");
        asks();
        await assert.rejects(evidence.step("two", "A", async () => {}, "ends", (asked) => asked.what), /the wallet was asked to sign a Note for .* between two steps/);
        assert.deepEqual([evidence.run.steps.map((s) => s.ok), actors[0]!.wallet.bound], [[true, false], []]);
      }
    });
    it("fails the run when it comes during a side check, right before one or while its last picture is taken", async () => {
      for (const holds of [true, false]) for (const when of ["during", "before", "last picture"]) {
        const { evidence, actors, asks } = await asking(`aside-${when}-${holds}`, holds);
        evidence.run.planned.push({ name: "two", part: "then" }, { name: "three", part: "then" });
        await evidence.step("one", "A", async () => {});
        if (when === "before") asks();
        let asked = false;
        if (when === "last picture") actors[0]!.page.screenshot = async () => (asked ||= (asks(), true), Buffer.of());
        await evidence.step("two", "A", async () => void (when === "during" && asks()), "aside");
        // The run goes on, and has failed.
        await evidence.step("three", "A", async () => {});
        assert.deepEqual([evidence.run.steps.map((s) => [s.ok, s.aside]), actors[0]!.wallet.bound], [[[true, undefined], [false, undefined], [true, undefined]], []]);
        assert.match(evidence.run.steps[1]!.error!, when === "before" ? /between two steps/ : /does not expect/);
        assert.deepEqual(await ended(evidence), ["failed", undefined]);
      }
    });
    it("fails the run when a side check fails by itself too, and passes one where only that happens", async () => {
      for (const asked of [true, false]) {
        const { evidence, asks } = await asking(`aside-both-${asked}`, false);
        await evidence.step("one", "A", async () => {
          if (asked) asks();
          throw new Error("too late");
        }, "aside");
        assert.deepEqual(await ended(evidence), [asked ? "failed" : "passed", undefined]);
      }
    });
    it("fails the run when a page sends something during a side check", async () => {
      const { evidence, actors } = await asking("aside-cut");
      await evidence.step("one", "A", async () => void actors[0]!.cut.push("/transactions"), "aside");
      assert.deepEqual(await ended(evidence), ["failed", undefined]);
    });
    it("fails the step for one that the person says no to, unless it is what the step expects", async () => {
      const cases: [string, (asked: Asked) => string, RegExp | null][] = [
        ["right", (asked) => asked.what, null],
        ["wrong", () => assert.fail("it is for another price"), /it is for another price/],
      ];
      for (const holds of [true, false]) for (const [folder, judges, why] of cases) {
        const { evidence, actors, asks } = await asking(`says-no-${folder}-${holds}`, holds);
        const step = evidence.step("one", "A", async () => {
          actors[0]!.wallet.refuses = true;
          asks();
        }, "ends", undefined, [judges]);
        await (why ? assert.rejects(step, why) : step);
        assert.deepEqual([evidence.run.steps[0]!.ok, actors[0]!.wallet.bound], [!why, []]);
      }
    });
    it("fails a step where the person would say no and is never asked, also in a run that sends nothing", async () => {
      const { evidence } = await asking("never-asked");
      await assert.rejects(evidence.step("one", "A", async () => {}, "ends", undefined, [(asked) => asked.what]), /wasn't asked for 1 of the 1/);
    });
    it("agrees to nothing on the other testnet, even in a step that sends what it likes", async () => {
      const { evidence, actors, asks } = await asking("other-testnet", false);
      await assert.rejects(evidence.step("one", "A", async () => asks(11155111), "ends", undefined, "any"), /on chain 11155111, and this run is on Amoy/);
      assert.deepEqual(actors[0]!.wallet.bound, []);
    });
    it("agrees on Sepolia alone in a run that is there", async () => {
      const { evidence, actors, asks } = await asking("on-sepolia", false);
      evidence.run.on = "Sepolia";
      await evidence.step("one", "A", async () => asks(11155111), "ends", undefined, "any");
      const amoy = await asking("on-sepolia-not-amoy", false);
      amoy.evidence.run.on = "Sepolia";
      await assert.rejects(amoy.evidence.step("one", "A", async () => amoy.asks(80002), "ends", undefined, "any"), /on chain 80002, and this run is on Sepolia/);
      assert.deepEqual([actors[0]!.wallet.bound.length, amoy.actors[0]!.wallet.bound.length], [1, 0]);
    });
    it("fails the first step when it comes before it, and agrees to nothing there", async () => {
      const { evidence, actors, asks } = await asking("before-the-first", false);
      asks();
      await assert.rejects(evidence.step("one", "A", async () => {}), /between two steps/);
      assert.deepEqual(actors[0]!.wallet.bound, []);
    });
    it("fails the step for one in a window that doesn't act in it", async () => {
      const { evidence, asks } = await asking("another-window");
      await assert.rejects(evidence.step("one", "B", async () => asks(), "ends", (asked) => asked.what), /does not expect/);
    });
    it("fails the step, and ends it, when the page asks again each time", async () => {
      const { evidence, actors } = await asking("again-and-again");
      const { wallet } = actors[0]!;
      let on = true;
      const again = async (): Promise<void> => {
        while (on) await answer(wallet, { method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed(80002))] });
      };
      // A page that never stops would hold the whole suite.
      await assert.rejects(evidence.step("one", "A", async () => void again(), "ends", (asked) => asked.what).finally(() => (on = false)), /the page asked the wallet \d+ times and didn't stop/);
    });
    it("waits for what a page asks once its last request is answered", async () => {
      const { evidence, actors } = await asking("one-after-another", false);
      const { wallet } = actors[0]!;
      const sign = () => answer(wallet, { method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed(80002))] });
      const note = (asked: Asked) => asked.what;
      let asked = false;
      actors[0]!.page.screenshot = async () => (asked ||= (void sign().then(sign).then(sign), true), Buffer.of());
      await evidence.step("one", "A", async () => {}, "ends", undefined, [note, note, note]);
      assert.deepEqual([evidence.run.steps[0]!.ok, wallet.bound.length], [true, 3]);
    });
    it("fails what cleans up, and lets it go on to its end", async () => {
      const { evidence, actors, asks } = await asking("cleaning");
      const { wallet } = actors[0]!;
      evidence.run.planned[0]!.part = "after";
      let done = false;
      await assert.rejects(evidence.step("one", "A", async (s) => {
        asks();
        await wallet.wanted[0]!.answered;
        await s.wait("the cancellation", async () => true, 1000);
        await s.screen();
        done = true;
      }), /does not expect/);
      assert.equal(done, true);
    });
  });
  describe("with wallets that send", () => {
    /** Asks a window's wallet as a page would, and says whether it agreed. */
    const asks = ({ wallet }: Actor, what: string, binds = true) => {
      const asked = { what, ...(binds ? { by: { from: "0x0000000000000000000000000000000000000001", chain: 80002 } } : {}) } as Asked;
      const one: Wanted = { asked, answered: Promise.resolve() };
      wallet.wanted.push(one);
      try {
        return (wallet.allows?.(asked), "agreed");
      } catch (e) {
        Object.assign(one, { declined: true, why: (e as Error).message });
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
    it("fails even a step that may ask for anything when it asks for a login that no sign-in is waiting for", async () => {
      const { evidence, actors } = await filmed("any-login", {});
      await assert.rejects(evidence.step("one", "A", async () => void asks(actors[0]!, "to sign “Decentraland Login”", false), "ends", undefined, "any"), /asked to sign “Decentraland Login”, which this step does not expect/);
    });
    it("lets only the window that acts agree to what it likes", async () => {
      const { evidence, actors } = await filmed("any-whose", {});
      let said = "";
      await assert.rejects(evidence.step("one", "A", async () => void (said = [asks(actors[0]!, "to tidy up"), asks(actors[1]!, "to buy")].join()), "ends", undefined, "any"), /asked to buy, which this step does not expect/);
      assert.equal(said, "agreed,declined");
    });
    it("lets no window agree while the harness does something of its own", async () => {
      const { evidence, actors } = await filmed("any-harness", {});
      let said = "";
      await assert.rejects(evidence.step("one", "Chain", async () => void (said = asks(actors[0]!, "to buy")), "ends", undefined, "any"), /asked to buy, which this step does not expect/);
      assert.equal(said, "declined");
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
  it("cleans up to the last step, whatever each says, and counts what they spent", async () => {
    const evidence = new Evidence(newFolder(join(root, "cleans-up")), record(["one", "two", "back", "tidy"]), priced(0.1), 0.2);
    await evidence.step("one", "A", async () => {});
    await assert.rejects(evidence.step("two", "A", () => Promise.reject(new Waiting("read up to block 7"))), Waiting);
    const did: string[] = [];
    await evidence.cleansUp([
      { name: "one", actor: "A", run: async () => void did.push("one") },
      { name: "back", actor: "A", onFailure: "goes on", run: (s) => (s.sent(HASH, "the harness"), did.push("back"), Promise.reject(new Waiting("read up to block 8"))) },
      { name: "tidy", actor: "A", run: async () => void did.push("tidy") },
    ]);
    assert.deepEqual(did, ["back", "tidy"]);
    assert.equal(totalGas(spendOf(evidence.run, [])), 0.1);
    assert.equal(evidence.run.blocked, "read up to block 7");
    assert.deepEqual(evidence.run.steps.map((s) => [s.name, s.ok, s.tx.length]), [["one", true, 0], ["two", false, 0], ["back", false, 1], ["tidy", true, 0]]);
    assert.equal(outcome({ ...evidence.run, endedAt: "2026-12-29T10:00:00.000Z" }), "blocked");
  });
  it("keeps a cleanup failure through a later wait and the first reason through two waits", async () => {
    for (const first of [new Error("could not cancel"), new Waiting("waiting for the listing")]) {
      const evidence = new Evidence(newFolder(join(root, "cleanup-outcome")), record(["cancel", "restore"]), priced(0), 0.2);
      await evidence.cleansUp([
        { name: "cancel", actor: "A", run: async () => { throw first; } },
        { name: "restore", actor: "B", run: async () => { throw new Waiting("waiting for the permission"); } },
      ]);
      assert.deepEqual(evidence.run.steps.map(s => s.error), [first.message, "waiting for the permission"]);
      const waiting = first instanceof Waiting;
      assert.equal(evidence.run.blocked, waiting ? first.message : "waiting for the permission");
      assert.equal(outcome({ ...evidence.run, endedAt: "now" }), waiting ? "blocked" : "failed");
    }
  });
  it("uses the cleanup step's stop and expected requests", async () => {
    const { evidence, actors } = await filmed("cleanup-requests", {});
    const a = actors[0]!;
    evidence.run.planned.push({ name: "back", part: "after" });
    await evidence.cleansUp([
      { name: "one", actor: "A", asks: [wantsBuy], run: async () => { a.wallet.allows!({ what: "to buy" }); } },
      { name: "back", actor: "A", stops: wantsBuy, run: async () => {
        a.wallet.wanted.push({ asked: { what: "to buy" }, declined: true, answered: Promise.resolve() });
      } },
    ]);
    assert.ok(evidence.run.steps[0]!.ok);
    assert.ok(evidence.run.steps[1]!.stopped);
    assert.equal(evidence.run.steps[1]!.detail, "asked to buy");
  });
  for (const kind of ["lost POL top-up", "lost MANA top-up", "already known", "late receipt", "preparation failed", "definite refusal", "top-up refused", "wrong receipt", "wrong reply hash"] as const) {
    it("accounts for direct dispatch through a failed step — " + kind, async t => {
      const { actors } = await filmed("direct", {});
      const { clientAt, topUp, permissionFees, readFees } = await import("./funding.mts");
      const { AMOY } = await import("./places.mts");
      const { generatePrivateKey } = await import("viem/accounts");
      const { keccak256, parseTransaction, http, toHex, parseEther } = await import("viem");
      const { turns, whyStop } = await import("./mode.mts");
      const endpoint = "http://127.0.0.1:8501";
      const chain = clientAt(AMOY, endpoint);
      const key = generatePrivateKey();
      const a = actors[0]!;
      const treasury = kind.includes("top-up");
      const none = kind === "preparation failed" || kind === "definite refusal" || kind === "top-up refused";
      const dispatched: string[] = [], onDisk: string[] = [];
      let visible = false, cleaned = false;
      t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        const { method, params, id } = JSON.parse(String(init.body));
        const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value });
        const refused = (message: string) => Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message } });
        switch (method) {
          case "eth_chainId": return result(toHex(AMOY.chain.id));
          case "eth_getTransactionCount": return result("0x3");
          case "eth_getBalance": return result(toHex(parseEther("10")));
          case "eth_call": return result(toHex(parseEther("10"), { size: 32 }));
          case "eth_estimateGas": return kind === "preparation failed" ? refused("execution reverted") : result("0x15000");
          case "eth_getBlockByNumber": return result({ baseFeePerGas: "0x1", number: "0x1" });
          case "eth_maxPriorityFeePerGas": return result("0x1");
          case "eth_getTransactionReceipt": return result((visible || kind === "wrong receipt") && params[0] === dispatched[0] ?
            { transactionHash: kind === "wrong receipt" ? HASH : params[0], gasUsed: "0x5208", effectiveGasPrice: "0x3b9aca00", logs: [], status: "0x1" } : null);
          case "eth_sendRawTransaction": {
            const hash = keccak256(params[0]);
            dispatched.push(hash);
            const file = join(evidence.dir, "run.json");
            if (existsSync(file)) {
              const snapshot = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
              onDisk.push(...snapshot.steps.flatMap(step => step.tx.map(tx => tx.hash)));
            }
            const tx = parseTransaction(params[0]);
            assert.equal(tx.chainId, AMOY.chain.id);
            if (kind === "top-up refused") return refused("insufficient funds for gas * price + value");
            if (treasury) {
              assert.equal(tx.value ?? 0n, kind.includes("POL") ? 1n : 0n);
              if (kind.includes("MANA")) assert.ok(tx.data?.startsWith("0xa9059cbb"));
              throw new Error("reply lost");
            }
            if (kind === "wrong reply hash") return result(HASH);
            return refused(kind === "definite refusal" ? "insufficient funds for gas * price + value" : "already known");
          }
          default: throw new Error("unexpected method " + method);
        }
      });
      a.wallet = testnetWallet({ key, transport: () => http(endpoint, { retryCount: 0 }) });
      for (const actor of actors) {
        actor.relayed = [];
        Object.assign(actor.context, { close: async () => {}, tracing: { start: async () => {}, stop: async () => {} } });
        Object.assign(actor.page, { video: () => null });
      }
      const run = record(["pay", "cleanup"]);
      run.windows = actors.map(x => ({ name: x.name, role: "", address: "" }));
      const evidence = new Evidence(newFolder(join(root, "dispatch")), run, txs => readFees(chain, txs), 1);
      await evidence.film(actors);
      await assert.rejects(evidence.step("pay", treasury ? "Treasury" : "A", async s => {
        if (treasury) await topUp(chain, key, [{ to: AMOY.mana, name: "A", gas: kind.includes("MANA") ? 0n : 1n,
          mana: kind.includes("MANA") ? 1n : 0n }], hash => s.dispatched(hash, "the treasury"), endpoint);
        else await a.wallet.sendOwn({ to: AMOY.mana, data: "0x" });
      }));
      assert.equal(dispatched.length, kind === "preparation failed" ? 0 : 1);
      assert.deepEqual(onDisk, dispatched);
      assert.deepEqual(run.steps[0]!.tx.map(tx => tx.hash), none ? [] : dispatched);
      await evidence.cleansUp([{ name: "cleanup", actor: "A", run: async () => { cleaned = true; } }]);
      assert.ok(cleaned);
      visible = kind === "late receipt";
      await evidence.close(r => { r.spend = spendOf(r, []); });
      assert.equal(outcome(run), "failed");
      assert.deepEqual(run.steps.flatMap(step => step.tx.map(tx => tx.hash)), none ? [] : dispatched);
      const total = totalGas(run.spend!);
      assert.equal(total, none ? 0 : visible ? 0.000021 : Infinity);
      if (!treasury && !none) {
        const restored = await permissionFees(chain, "A", a.wallet);
        assert.equal(restored?.tx[0]?.hash, dispatched[0]);
        assert.equal(restored?.tx[0]?.fee, visible ? total : null);
        assert.deepEqual(restored?.unresolved, []);
      }
      let started = false;
      await turns<string>(0)("Amoy", { waits: async () => null, stops: async () => whyStop(total, 1, null),
        sent: () => 0, run: async () => { started = true; return "next"; } });
      assert.equal(started, none || visible);
    });
  }
  for (const kind of ["lost Credits purchase", "gateway", "ambiguous", "unpriced permission", "definite refusal", "late receipt", "settled mint"] as const) {
    it("starts the next paid case only with a known result after " + kind, async () => {
      const { actors } = await filmed("batch", {});
      const a = actors[0]!;
      for (const actor of actors) {
        Object.assign(actor.wallet, { lost: 0 });
        Object.assign(actor, { relayed: [] });
        Object.assign(actor.context, { close: async () => {}, tracing: { start: async () => {}, stop: async () => {} } });
        Object.assign(actor.page, { video: () => null });
      }
      const run = record(["buy", "cleanup"]);
      run.windows = actors.map(x => ({ name: x.name, role: "", address: "" }));
      const evidence = new Evidence(newFolder(join(root, "batch-step")), run, ["late receipt", "settled mint"].includes(kind) ? priced(0.03) : async () => {}, 1);
      await evidence.film(actors);
      await evidence.step("buy", "A", async () => {
        if (kind === "unpriced permission") a.wallet.sent.push(HASH);
        else if (kind === "late receipt") a.relayed.push(Promise.resolve(HASH));
        else {
          const refused = kind === "definite refusal";
          a.relayed.push(Promise.resolve(refused ? "none" : null));
          if (kind !== "lost Credits purchase") a.relay.push({ status: kind === "gateway" ? 504 : 500, hash: null, notSent: refused });
        }
      });
      if (kind === "settled mint") await matchedMint(a, 0, HASH);
      const cleaned: string[] = [];
      await evidence.cleansUp([{ name: "cleanup", actor: "A", run: async () => { cleaned.push("done"); } }]);
      assert.deepEqual(cleaned, ["done"]);
      if (kind === "late receipt") a.relay.push({ status: 200, hash: HASH }, { status: 200, hash: HASH });
      await evidence.close(r => { r.spend = spendOf(r, []); });
      const total = totalGas(run.spend!);
      const known = ["definite refusal", "late receipt", "settled mint"].includes(kind);
      const { whyStop, turns } = await import("./mode.mts");
      let starts = 0;
      const batch = turns<string>(0);
      for (const spent of [0, total]) await batch("Amoy", {
        waits: async () => null, stops: async () => whyStop(spent, 1, null), sent: () => 0,
        run: async () => { starts++; return "done"; },
      });
      assert.equal(starts, known ? 2 : 1);
      assert.equal(total, known ? (kind === "definite refusal" ? 0 : 0.03) : Infinity);
      if (!known) assert.doesNotMatch(JSON.stringify(run.steps), /relay sent nothing/i);
    });
  }

  for (const duplicate of [true, false]) it("drains the last checkout request " + (duplicate ? "and fails a late duplicate" : "with one payment"), async () => {
    const { protectWorldBuy } = await import("./world-settlement.mts");
    const { evidence, actors } = await filmed("world-close", {});
    const a = actors[0]! as import("./scenarios.mts").Person;
    const origin = evidence.run.site;
    let handle!: (route: unknown) => Promise<void>;
    let forwarded = 0, aborted = 0;
    for (const actor of actors) {
      Object.assign(actor, { relayed: [] });
      Object.assign(actor.context, { close: async () => {}, tracing: { stop: async () => {} },
        route: async (_: unknown, handler: typeof handle) => { handle = handler; } });
      Object.assign(actor.page, { video: () => null, mainFrame: () => frame });
    }
    const frame = { url: () => origin };
    a.address = "0x" + "01".repeat(20) as typeof HASH;
    a.relayReply = () => () => {};
    const gate = a.worldGate = await protectWorldBuy(a, origin);
    const to = ("0x" + "02".repeat(20)) as typeof HASH;
    const route = {
      request: () => ({ method: () => "POST", frame: () => frame, redirectedFrom: () => null,
        url: () => origin + "/transactions-api/v1/transactions",
        postDataJSON: () => ({ transactionData: { from: a.address, params: [to, "0xaa"] } }) }),
      fetch: async () => { forwarded++; return { ok: () => true, status: () => 200, json: async () => ({ txHash: HASH }) }; },
      fulfill: async () => {}, abort: async () => { await new Promise(resolve => setImmediate(resolve)); aborted++; },
    };
    await evidence.step("one", "A", async () => {
      gate.startStore();
      gate.queue({ to, data: "0xaa", nonce: 0n, call: "0x" });
      await handle(route);
    });
    if (duplicate) Object.assign(a.context, { close: async () => { void handle(route); } });
    await evidence.close(() => {});
    assert.equal(outcome(evidence.run), duplicate ? "failed" : "passed");
    assert.deepEqual([forwarded, aborted, a.wallet.wanted.length], [1, Number(duplicate), 0]);
  });
  it("counts a relay answer during the final allSent wait exactly once, even without a receipt", async () => {
    for (const mined of [true, false]) {
      const { actors } = await filmed("late-relay", {});
      const a = actors[0]!;
      for (const actor of actors) {
        Object.assign(actor.wallet, { lost: 0 });
        Object.assign(actor.context, { close: async () => {}, tracing: { start: async () => {}, stop: async () => {} } });
        Object.assign(actor.page, { video: () => null });
      }
      const run = record(["one"]);
      run.windows = actors.map(x => ({ name: x.name, role: "", address: "" }));
      const evidence = new Evidence(newFolder(join(root, "last-hash")), run, mined ? priced(0.1) : async () => {}, 0.2);
      await evidence.film(actors);
      const late = ("0x" + "ab".repeat(32)) as typeof HASH;
      let arrive!: () => void;
      a.relayed = [new Promise(resolve => { arrive = () => {
        a.relay.push({ status: 200, hash: HASH }, { status: 200, hash: late });
        resolve(late);
      }; })];
      await evidence.step("one", "A", async () => { a.relay.push({ status: 200, hash: HASH }); });
      const sent = allSent(a, 1000);
      arrive();
      assert.deepEqual(await sent, [late]);
      await evidence.close(r => { r.spend = spendOf(r, []); });
      assert.deepEqual(run.steps[0]!.tx.map(t => t.hash), [HASH, late]);
      assert.deepEqual(run.spend, [{ payer: "the relay", transactions: 2, gas: mined ? 0.2 : null }]);
      assert.equal(totalGas(run.spend!), mined ? 0.2 : Infinity);
    }
  });
  it("keeps no trace of a window that was shown what a key signed for real", async () => {
    const { evidence, actors } = await filmed("traces", {});
    const kept: string[] = [];
    for (const a of actors) Object.assign(a, { context: { tracing: { stop: async (o?: { path: string }) => void kept.push(`${a.name}: ${o ? "kept" : "dropped"}`) }, close: async () => {} }, page: { video: () => null } });
    untraced.add(actors[0]!.page);
    await evidence.close(() => {});
    assert.deepEqual([kept, evidence.run.windows.map((w) => w.trace)], [["A: dropped", "B: kept"], [undefined, "trace-B.zip"]]);
  });
  it("pictures isolated Shop and login screens, discarding a signature even if it appears during capture", async () => {
    const { evidence, actors } = await filmed("isolated", {});
    let at = "https://shop.example/shop", clear = true, change = false;
    const frame = { evaluate: async () => clear };
    const page = Object.assign(actors[0]!.page, {
      url: () => at, frames: () => [frame],
      screenshot: async () => { if (change) clear = false; return Buffer.of(); },
    });
    purchasePictures(page, "https://shop.example");
    assert.ok(untraced.has(page));
    const steps = ["login", "review", "cancel", "stopped", "changed", "visible", "elsewhere"];
    evidence.run.planned.splice(0, evidence.run.planned.length, ...steps.map(name => ({ name, part: "when" as const })));
    for (const name of steps) {
      at = name === "login" ? "https://shop.example/auth/login" : name === "elsewhere" ? "https://other.example/shop" : "https://shop.example/shop/token/1";
      change = name === "changed";
      if (name === "elsewhere") clear = true;
      await evidence.step(name, "A", async () => {});
      assert.equal(evidence.run.steps.at(-1)!.shots.some(s => s.window === "A"), steps.indexOf(name) < 4, name);
    }
  });
  it("keeps no picture of a window at a page that shows a private address, also when it gets there meanwhile", async () => {
    const { evidence, actors } = await filmed("private", {});
    let at = "https://shop.example/credits";
    const page = actors[0]!.page as unknown as { url: () => string; screenshot: () => Promise<Buffer> };
    page.url = () => at;
    pictured.set(actors[0]!.page, () => at.startsWith("https://shop.example/"));
    const { planned } = evidence.run;
    for (const name of ["private one", "private two", "private three"]) planned.push({ name, part: "when" });
    evidence.run.planned.splice(0, planned.length - 3);
    const files = async (name: string) => (await evidence.step(name, "A", async () => {}), evidence.run.steps.at(-1)!);
    assert.equal((await files("private one")).shots.some((s) => s.window === "A"), true);
    page.screenshot = async () => ((at = "https://pay.example/order"), Buffer.of());
    const moved = await files("private two");
    page.screenshot = async () => assert.fail("it was pictured");
    const there = await files("private three");
    for (const step of [moved, there]) {
      assert.equal(step.shots.some((s) => s.window === "A"), false);
      assert.match(step.notes.join(), /No picture of A's window: it is at a page that shows a private address/);
    }
  });
  it("refuses a step out of the planned order", async () => {
    const evidence = new Evidence(newFolder(join(root, "order")), record(["one", "two"]), priced(0), 0.2);
    await assert.rejects(spendy(evidence, "two"), /not the next planned step/);
  });
});
