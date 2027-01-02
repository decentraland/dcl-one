import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Hex } from "viem";
import { Evidence } from "./evidence.mts";
import { reconcileEmail, type EmailAudit } from "./email-funds.mts";
import { SEPOLIA } from "./places.mts";
import { listingLeft, outcome, spendOf, type RunRecord } from "./report.mts";

test("final checks survive a cut, missing cancellation, revert, lost reply or unreadable balance", async () => {
  for (const fault of ["none", "cut", "open", "revert", "lost", "missing", "nonce"]) {
    const dir = mkdtempSync(join(tmpdir(), "final-"));
    try {
      const first = ("0x" + "12".repeat(32)) as Hex;
      const second = ("0x" + "13".repeat(32)) as Hex;
      const audit: EmailAudit = { attempts: [first, second].map(hash => ({ hash, cost: 100_000_000_000_000n })) };
      if (fault === "open") { audit.expires = 1800000000; audit.published = true; }
      const run = {
        uc: "UC-27c", scenario: "UC-27c", title: "Offer", site: "https://shop.example", commit: "example",
        startedAt: new Date().toISOString(), endedAt: null, windows: [], on: "Sepolia",
        planned: [{ name: "offer", part: "when" }], emailGuard: { aborted: [], denied: [], refused: [] },
        steps: [{ name: "offer", actor: "A", ok: true, waits: [], notes: [], shots: [], ms: 10,
          tx: [{ hash: first, by: "A's wallet" }] }],
      } as unknown as RunRecord;
      const evidence = new Evidence(dir, run, async () => {}, 1);
      const events: string[] = [];
      const a = {
        wallet: { address: SEPOLIA.mana, sent: fault === "lost" ? [first] : [first, second], submissions: 2, lost: Number(fault === "lost") },
        cut: fault === "cut" ? ["email-denied-read"] : [],
        finishEmail: async () => {
          events.push("drain");
          if (fault === "cut" || fault === "open") throw new Error("private marker");
        },
      };
      const b = { wallet: { sent: [], submissions: 0, bound: [] }, get cut() { events.push("B"); return fault === "cut" ? ["bad"] : []; } };
      await evidence.close(async r => {
        await reconcileEmail(r, a as never, [b] as never, {
          audit, expected: { nonce: 0, gas: 200_000_000_000_000n, mana: 5n, lands: ["1"] },
          receipt: async hash => {
            events.push(hash);
            if (fault === "missing" && hash === first) throw new Error("private marker");
            return { transactionHash: hash, from: SEPOLIA.mana, status: fault === "revert" && hash === first ? "reverted" : "success",
              gasUsed: 50_000n, effectiveGasPrice: 1_000_000_000n };
          },
          final: async () => ({
            nonce: async () => { events.push("nonce"); if (fault === "nonce") throw new Error(); return 2; },
            gas: async () => { events.push("gas"); return 100_000_000_000_000n; },
            mana: async () => { events.push("mana"); return 5n; },
            lands: async () => { events.push("lands"); return ["1"]; },
          }),
        });
        r.spend = spendOf(r, []);
      });
      const json = readFileSync(join(dir, "run.json"), "utf8");
      const html = readFileSync(join(dir, "report.html"), "utf8");
      const saved = JSON.parse(json) as RunRecord;
      assert.equal(events[0], "drain");
      for (const name of [first, second, "nonce", "gas", "mana", "lands", "B"]) assert.ok(events.includes(name), name);
      assert.equal(outcome(saved), fault === "none" ? "passed" : "failed", fault);
      assert.equal(saved.spend![0]!.gas, fault === "missing" ? null : 0.0001);
      assert.equal(saved.steps[0]!.tx[1]!.fee, 0.00005);
      assert.ok(!json.includes("private marker"));
      if (fault === "missing") assert.match(html, /unknown/i);
      if (fault === "revert") assert.match(json, /email-reverted/);
      if (fault === "cut") assert.match(json, /email-other-actor/);
      if (fault === "open") {
        assert.match(html, /1 MANA offer is still open/);
        assert.ok(html.includes(new Date(1800000000000).toISOString()));
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a listing that ends bought, open or unread fails the run and is named in the report", async () => {
  for (const rent of [false, true]) for (const state of ["cancelled", rent ? "rented" : "bought", "open", "unknown"] as const) {
    const run = { uc: rent ? "UC-28d" : "UC-26d", steps: [] } as unknown as RunRecord;
    const id = "00000000-0000-4000-8000-000000000001";
    await reconcileEmail(run, { wallet: { address: SEPOLIA.mana, sent: [], submissions: 0, lost: 0 }, cut: [], finishEmail: async () => {} } as never, [], {
      audit: { attempts: [], listing: { price: "1", expires: 1800000000, published: true, id, ...(rent ? { rent } : {}),
        state: async () => { if (state === "unknown") throw new Error("private marker"); return state; } } },
      expected: { nonce: 4, gas: 20n, mana: 4n, lands: ["1"] }, receipt: async () => { throw new Error(); },
      final: async () => ({ nonce: async () => 4, gas: async () => 20n, mana: async () => 4n, lands: async () => ["1"] }),
    });
    assert.deepEqual(run.emailFailures, state === "cancelled" ? undefined : ["email-listing-" + state]);
    assert.deepEqual(run.emailListing, state === "cancelled" ? undefined
      : { price: "1", until: new Date(1800000000000).toISOString(), published: true, state, ...(rent ? { rent } : {}), id });
    if (run.emailListing) assert.match(listingLeft(run.emailListing), { bought: /bought the LAND for 1 MANA.*Trade 0{8}-/, rented: /rented the LAND at 1 MANA a day.*claim it back.*Listing 0{8}-/,
      open: rent ? /rental listing at 1 MANA a day is still open.*can rent it until 2027-01-15.*Listing/ : /is still open.*can buy it until 2027-01-15.*Trade/, unknown: /may still be open/, cancelled: /-/ }[state]);
  }
});

test("the report says how much gas the email account asked for and used", async () => {
  for (const gas of [9n, undefined]) {
    const hash = ("0x" + "12".repeat(32)) as Hex;
    const run = { uc: "UC-29f", steps: [{ name: "rent", tx: [{ hash, by: "A's wallet" }] }] } as unknown as RunRecord;
    const a = { wallet: { address: SEPOLIA.mana, sent: [hash], submissions: 1, lost: 0 }, cut: [], finishEmail: async () => {} };
    await reconcileEmail(run, a as never, [], {
      audit: { attempts: [{ hash, cost: 100n, ...(gas ? { gas } : {}) }] }, expected: { nonce: 4, gas: 20n, mana: 4n, lands: [] },
      receipt: async () => ({ transactionHash: hash, from: SEPOLIA.mana, status: "success", gasUsed: 2n, effectiveGasPrice: 3n }),
      final: async () => ({ nonce: async () => 5, gas: async () => 14n, mana: async () => 4n, lands: async () => [] }),
    });
    assert.equal(run.emailFailures, undefined);
    assert.deepEqual(run.steps[0]!.tx[0]!.gas, gas ? { asked: 9, used: 2 } : undefined);
  }
});

test("B may trade its LAND in the paid cases that need it alone, and no more than that", async () => {
  const [buys, allows, cancels, more] = ["12", "13", "14", "15"].map(x => ("0x" + x.repeat(32)) as Hex);
  const after = async (uc: string, sent: Hex[], bound: number, submissions = sent.length, caseId?: string) => {
    const run = { uc, steps: [{ name: "buy", tx: [...sent, buys!].map(hash => ({ hash, by: "a wallet" })) }] } as unknown as RunRecord;
    const a = { wallet: { address: SEPOLIA.mana, sent: [buys], submissions: 1, lost: 0 }, cut: [], finishEmail: async () => {} };
    const b = { wallet: { sent, submissions, lost: 0, bound: Array(bound).fill({}) }, cut: [] };
    await reconcileEmail(run, a as never, [b] as never, {
      audit: { ...(caseId ? { caseId } : {}), attempts: [{ hash: buys!, cost: 10n }] }, expected: { nonce: 4, gas: 20n, mana: 4n, lands: ["1"] },
      receipt: async hash => ({ transactionHash: hash, from: SEPOLIA.mana, status: "success", gasUsed: 2n, effectiveGasPrice: 3n }),
      final: async () => ({ nonce: async () => 5, gas: async () => 14n, mana: async () => 4n, lands: async () => ["1"] }),
    });
    return run.emailFailures ?? [];
  };
  for (const uc of ["UC-25j", "UC-27d", "UC-29f"]) assert.deepEqual(await after(uc, [allows!], 1), []);
  assert.deepEqual(await after("UC-25j", [allows!, cancels!], 1), []);
  assert.deepEqual(await after("UC-25j", [], 2), ["email-other-actor"]);
  assert.deepEqual(await after("UC-25j", [allows!, cancels!, more!], 1), ["email-other-actor"]);
  assert.deepEqual(await after("UC-25j", [allows!], 1, 2), ["email-other-actor"]);
  assert.deepEqual(await after("UC-30c", [allows!, cancels!], 2, 2, "UC-30c-rent"), []);
  for (const run of [undefined, "UC-30c-claim"]) assert.deepEqual(await after("UC-30c", [allows!, cancels!], 2, 2, run), ["email-other-actor"]);
  for (const uc of ["UC-27c", "UC-31c"]) {
    assert.deepEqual(await after(uc, [allows!], 0), ["email-other-actor"]);
    assert.deepEqual(await after(uc, [], 1), ["email-other-actor"]);
  }
});
