import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, parseEther, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import { CASES } from "./cases.mts";
import { SEPOLIA_LAND, SEPOLIA_MASKS } from "./contracts.mts";
import { tierOf } from "./levels.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import type { StepTools } from "./evidence.mts";
import { onPaper, type Person } from "./scenarios.mts";
import { blocksAtPress, ended, holdBuyer, listingFrom, nextAction, tryOldPurchase, withReceipt } from "./stale-buy.mts";
import { testnetWallet } from "./wallet.mts";

const addr = (n: number) => ("0x" + String(n).padStart(40, "0")) as Hex;
const receipt = "0x" + "25".repeat(32);
const sites = "https://127.0.0.1:8080";
const user = { a: addr(1), b: addr(2), gas: false };

describe("a buyer who can still see an old listing", () => {
  it("has six local-only variants, a distinct visitor after the sale and no paid path", async () => {
    const rows = CASES.filter(s => /^UC-25[n-s]$/.test(s.id));
    assert.deepEqual(rows.map(s => s.id), [..."nopqrs"].map(v => "UC-25" + v));
    for (const [i, s] of rows.entries()) {
      assert.ok(s.localOnly && s.on === SEPOLIA && !s.sends && tierOf(s) === "critical");
      assert.ok(!onPaper(s).some(step => step.stops || step.asks));
      assert.equal(!!s.third, i === 2 || i === 3);
      assert.match(s.title, i % 2 ? /without permission/ : /with permission/);
      const ready = withReceipt(s, receipt);
      const run = { ...user, third: addr(3) };
      assert.equal(await ready.pending!(sites, run), null);
      assert.ok(await ready.pending!("https://example.test", run));
      assert.ok(await ready.pending!(sites, { ...run, gas: true }));
      if (s.third) assert.ok(await ready.pending!(sites, user));
      for (const value of [undefined, "0xno", receipt.slice(0, -1)])
        assert.ok(await withReceipt(s, value).pending!(sites, run));
    }
  });

  it("reports all three heights and rejects a caught-up or unknown index", () => {
    assert.equal(blocksAtPress("UC-25p", "order-buy", 8, 10n, 9n), "UC-25p • press order-buy • LAND index 8 • chain 10 • receipt 9");
    for (const index of [null, undefined, 9, 10]) assert.throws(() => blocksAtPress("UC-25n", "land-buy", index, 10n, 9n));
    assert.throws(() => blocksAtPress("UC-25n", "land-buy", 8, 10n, 11n));
  });

  it("keeps the Ethereum wearable on the local held path with its own cancellation and cursor", async () => {
    const row = CASES.find(s => s.id === "UC-43j")!;
    assert.ok(row.localOnly && row.unfilmed && !row.sends && row.on === SEPOLIA);
    const ready = withReceipt(row, undefined, receipt, "8124", "z".repeat(32));
    assert.equal(await ready.pending!(sites, user), null);
    assert.ok(await ready.pending!(sites, { ...user, gas: true }));
    assert.ok(await ready.pending!("https://example.test", user));
    assert.ok(await withReceipt(row, receipt).pending!(sites, user));
    assert.ok(!onPaper(ready).some(s => s.stops || s.asks));
  });
  it("presses each offered action only once, including Authorize after Buy", () => {
    const seen = new Set<string>();
    for (const action of ["order-buy", "authorize-step-action"]) {
      assert.equal(nextAction([action], seen), action);
      seen.add(action);
      assert.equal(nextAction([action], seen), undefined);
    }
    assert.equal(nextAction(["buy-modal-buy"], new Set()), "buy-modal-buy");
    assert.equal(nextAction(["authorize-step-action"], new Set()), "authorize-step-action");
  });

  it("requires a real explanation and accepts the chain check when the price changed", () => {
    const shorter = "We couldn’t complete your purchase this time. This item is no longer available.";
    assert.ok(ended(shorter, false) && ended(shorter, true));
    assert.ok(!ended("We couldn't complete your purchase this time.", true));
    for (const text of ["This listing is no longer available, so nothing was bought.", "This listing could not be read. It may have been sold or cancelled.", "The seller isn't selling this item right now."]) {
      assert.ok(ended(text, false));
      assert.ok(!ended(text, true));
    }
    assert.ok(ended("This item is no longer available, so nothing was bought.", true));
    assert.ok(ended("The price for this item changed while you were here.", true));
    for (const text of ["Authorize MANA", "This listing changed. Close and review it again.", "We couldn't check this listing. Try again in a moment.", "Insufficient funds"]) assert.ok(!ended(text, true));
    assert.ok(!ended("We couldn't check this listing. Try again in a moment.", false));
  });

  it("binds the decoded receipt call to A, the expected action, one parcel and exactly 1 MANA", () => {
    const zero = ("0x" + "00".repeat(32)) as Hex;
    const asset = { assetType: 3n, contractAddress: SEPOLIA_LAND as Hex, value: 7n, beneficiary: addr(2), extra: "0x" } as const;
    const trade = {
      signer: user.a, signature: "0x" as const, sent: [asset],
      received: [{ ...asset, assetType: 1n, contractAddress: SEPOLIA.mana, value: parseEther("1"), beneficiary: user.a }],
      checks: { uses: 1n, expiration: 5n, effective: 0n, salt: zero, allowedRoot: zero, allowedProof: [], externalChecks: [], signerSignatureIndex: 0n, contractSignatureIndex: 0n },
    };
    for (const cancel of [true, false]) {
      const input = (trades: (typeof trade)[]) => encodeFunctionData({ abi: CALLS, functionName: cancel ? "cancelSignature" : "accept", args: [trades] });
      assert.equal(listingFrom(input([trade]), user.a, cancel).token.tokenId, "7");
      assert.throws(() => listingFrom(input([trade]), user.a, cancel, SEPOLIA_MASKS));
      const mask = input([{ ...trade, sent: [{ ...asset, contractAddress: SEPOLIA_MASKS }] }]);
      assert.equal(listingFrom(mask, user.a, cancel, SEPOLIA_MASKS).token.contract, SEPOLIA_MASKS);
      assert.throws(() => listingFrom(mask, user.a, cancel));
      assert.throws(() => listingFrom(input([trade]), user.b, cancel));
      assert.throws(() => listingFrom(input([trade]), user.a, !cancel));
      assert.throws(() => listingFrom(input([trade, trade]), user.a, cancel));
      assert.throws(() => listingFrom(input([{ ...trade, received: [{ ...trade.received[0]!, value: 1n }] }]), user.a, cancel));
    }
  });

  it("follows both kinds of Buy into Authorize and keeps the Shop's words on failure", async () => {
    for (const land of [true, false]) {
      const wallet = testnetWallet({ holds: true, address: user.b });
      const presses: string[] = [], heights: string[] = [], notes: string[] = [];
      const buy = land ? "order-buy" : "buy-modal-buy";
      const screens = ["Buy for 1 MANA", "Authorize MANA", "The request was cancelled."];
      const page = {
        evaluateHandle: async () => ({ evaluate: async () => screens, dispose: async () => {} }),
        evaluate: async () => ({ available: [presses.includes(buy) ? "authorize-step-action" : buy] }),
        getByTestId: (id: string) => ({
          innerText: async () => id,
          click: async () => {
            presses.push(id);
            if (id === "authorize-step-action") await wallet.request({ method: "eth_sendTransaction", params: [{
              from: user.b, to: AMOY.mana, data: encodeFunctionData({ abi: CALLS, functionName: "approve", args: [AMOY.marketplace, parseEther("1")] }),
            }] }).catch(() => {});
          },
        }),
        waitForTimeout: async () => {},
      };
      const tools = { shot: async () => {}, note: (note: string) => notes.push(note), permission: () => {} };
      await assert.rejects(tryOldPurchase({ page, wallet } as unknown as Person, tools as unknown as StepTools, !land,
        land ? async id => { heights.push(id); } : undefined), land ? /authorize MANA/ : /price changed.*authorize MANA/);
      assert.deepEqual(presses, [...(land ? ["land-buy"] : []), buy, "authorize-step-action"]);
      assert.deepEqual(heights, land ? presses : []);
      assert.deepEqual(notes.slice(-3), screens.map((words, i) => "Screen " + (i + 1) + "\n" + words));
      assert.equal(wallet.bound.length, 0);
    }
  });

  it("holds the request and identifies the operation even when setup could send", async () => {
    for (const where of [SEPOLIA, AMOY]) for (const holds of [true, false]) for (const approval of [true, false]) {
      const account = addr(3);
      const w = testnetWallet({ chainId: where.chain.id, holds, address: account });
      holdBuyer(w, where === AMOY);
      const data = approval ? encodeFunctionData({ abi: CALLS, functionName: "approve", args: [where.marketplace, parseEther("1")] })
        : encodeFunctionData({ abi: CALLS, functionName: "executeOrder", args: [SEPOLIA_LAND, 1n, parseEther("1")] });
      let signed = false;
      await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: account, to: approval ? where.mana : where.marketplace, data }] },
        undefined, async () => { signed = true; throw new Error("signed"); }));
      assert.deepEqual([signed, w.bound.length, w.submissions, w.wanted.length], [false, 0, 0, 1]);
      const asked = w.wanted[0]!;
      assert.ok(asked.declined);
      assert.match(asked.why!, approval ? /authorize MANA/ : /purchase/);
      if (where === AMOY) assert.match(asked.why!, /price changed/);
    }
  });
});
