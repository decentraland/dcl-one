import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Hex } from "viem";
import { Evidence } from "./evidence.mts";
import { reconcileEmail, type EmailAudit } from "./email-funds.mts";
import { SEPOLIA } from "./places.mts";
import { outcome, spendOf, type RunRecord } from "./report.mts";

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
