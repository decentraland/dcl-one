import { describe, expect, it } from "vitest";

import type { PurchaseState } from "../model/purchase";
import { nameRegistration, parcelResale, storeMint, web3 } from "../payment/fixtures";
import {
  applyEvent,
  canTransition,
  checkoutSummary,
  groupSent,
  InvalidTransition,
  newCheckout,
  prepareResume,
  resumePlan,
  type GroupEvent,
} from "./machine";
import { partitionCart, type PricedLine } from "./partition";

function checkout(): PurchaseState {
  const s = web3();
  const lines: PricedLine[] = [storeMint(s), parcelResale(s), nameRegistration(s)].map((offer, i) => ({
    line: { id: `l${i}`, asset: offer.asset, quantity: 1, method: null, listing: {}, display: { name: "x" }, provenance: {}, seen: null, addedAt: 0 },
    offer,
  }));
  return newCheckout("0xABC", partitionCart(lines, s, { report: () => {} }).groups, 1, "c1");
}

function run(state: PurchaseState, keyId: string, events: GroupEvent[]): PurchaseState {
  return events.reduce((s, e, i) => applyEvent(s, keyId, e, 10 + i), state);
}

describe("the group state machine", () => {
  it("each group advances alone: idle -> authorizing -> submitted -> pending -> confirmed", () => {
    let state = checkout();
    const [credits, mana, name] = state.groups.map((g) => g.keyId) as [string, string, string];
    expect(state.account).toBe("0xabc");
    state = run(state, credits, [
      { type: "authorize" },
      { type: "authorized", creditIds: ["0xa1"] },
      { type: "submit" },
      { type: "hash", txHash: "0xd4" },
      { type: "observed" },
      { type: "confirmed" },
    ]);
    state = run(state, mana, [{ type: "authorize" }, { type: "failed", failure: { kind: "rejected", message: "user rejected" } }]);
    state = run(state, name, [{ type: "authorize" }, { type: "authorized", creditIds: ["0xb2"] }, { type: "submit" }]);
    expect(state.groups.map((g) => g.status)).toEqual(["confirmed", "failed", "submitted"]);
    expect(state.groups[0]).toMatchObject({ txHash: "0xd4", creditIds: ["0xa1"], attempts: 1 });
    expect(checkoutSummary(state)).toMatchObject({ confirmed: 1, failed: 1, submitted: 1, complete: false, settled: 1, total: 3 });
  });

  it("keeps who was handed the payment until it ends, and forgets it when the group is started again", () => {
    let state = checkout();
    const keyId = state.groups[0]!.keyId;
    state = run(state, keyId, [{ type: "authorize" }, { type: "authorized", creditIds: ["0xa1"] }, { type: "submit", sentBy: "relay" }]);
    expect(state.groups[0]!.sentBy).toBe("relay");
    state = run(state, keyId, [{ type: "failed", failure: { kind: "rejected", message: "The relay refused this purchase." } }, { type: "authorize" }]);
    expect(state.groups[0]!.sentBy).toBeUndefined();
    state = run(state, keyId, [{ type: "authorized", creditIds: ["0xa1"] }, { type: "submit", sentBy: "wallet" }, { type: "hash", txHash: "0xd4" }, { type: "observed" }, { type: "confirmed" }]);
    expect(state.groups[0]).toMatchObject({ status: "confirmed", sentBy: "wallet" });
  });

  it("resumes only unfinished groups: confirmed are left alone, handed-off ones are watched, never re-run", () => {
    let state = checkout();
    const [credits, mana, name] = state.groups.map((g) => g.keyId) as [string, string, string];
    state = run(state, credits, [{ type: "authorize" }, { type: "submit" }, { type: "confirmed", txHash: "0x1" }]);
    state = run(state, mana, [{ type: "authorize" }, { type: "submit" }]);
    state = run(state, name, [{ type: "authorize" }, { type: "authorized", creditIds: ["0xb2"] }]);
    const plan = resumePlan(state);
    expect(plan.done.map((g) => g.keyId)).toEqual([credits]);
    expect(plan.watch.map((g) => g.keyId)).toEqual([mana]);
    expect(plan.run.map((g) => g.keyId)).toEqual([name]);
    expect(plan.release, "a credit authorized for a group nothing was handed off for is cancelled first").toEqual(["0xb2"]);
    const resumed = run(prepareResume(state, 50), name, [{ type: "authorize" }]);
    expect(resumed.groups[2]).toMatchObject({ status: "authorizing", attempts: 2, creditIds: [] });
    expect(resumed.groups[0]!.status).toBe("confirmed");
  });

  it("keeps the payment a group signed from its hand-off until it ends", () => {
    const payment = { to: "0x1", data: "0xda", nonce: "7", fromBlock: "100", firstSentAt: 1, unansweredAt: 1 };
    let state = checkout();
    const key = state.groups[1]!.keyId;
    state = run(state, key, [{ type: "authorize" }]);
    expect(canTransition(state.groups[1]!, { type: "signed", payment }), "nothing was handed off yet").toBe(false);
    const sent = run(state, key, [{ type: "submit" }, { type: "signed", payment }]);
    expect(sent.groups[1]).toMatchObject({ status: "submitted", payment });
    expect(run(sent, key, [{ type: "signed", payment: null }]).groups[1]!.payment).toBeUndefined();
    expect(run(sent, key, [{ type: "confirmed", txHash: "0x1" }]).groups[1]!.payment).toBeUndefined();
    expect(run(sent, key, [{ type: "failed", failure: { kind: "rejected", message: "never sent" } }]).groups[1]!.payment).toBeUndefined();
    const hashed = run(sent, key, [{ type: "hash", txHash: "0xd4" }]);
    expect(canTransition(hashed.groups[1]!, { type: "signed", payment: null }), "it has its transaction to follow").toBe(false);
    expect(canTransition(hashed.groups[1]!, { type: "signed", payment: { ...payment, data: "0xdb" } }), "another payment").toBe(false);
    expect(run(hashed, key, [{ type: "signed", payment: { ...payment, unansweredAt: 2 } }]).groups[1]).toMatchObject({ txHash: "0xd4", payment: { ...payment, unansweredAt: 2 } });
  });

  it("notes when a handed-off group's credit was seen expired, for that attempt only", () => {
    let state = checkout();
    const key = state.groups[0]!.keyId;
    state = run(state, key, [{ type: "authorize" }, { type: "authorized", creditIds: ["0xc1"], expiresAt: 900 }]);
    expect(canTransition(state.groups[0]!, { type: "creditOver" }), "nothing was handed off yet").toBe(false);
    state = applyEvent(run(state, key, [{ type: "submit" }, { type: "hash", txHash: "0xd4" }]), key, { type: "creditOver" }, 1_000_000);
    expect(state.groups[0]).toMatchObject({ creditExpiresAt: 900, creditOverAt: 1_000_000 });
    const again = run(state, key, [{ type: "failed", failure: { kind: "reverted", message: "over" } }, { type: "authorize" }]).groups[0]!;
    expect([again.creditExpiresAt, again.creditOverAt]).toEqual([undefined, undefined]);
  });

  it("a handed-off transaction is never failed on a guess", () => {
    let state = checkout();
    const key = state.groups[0]!.keyId;
    state = run(state, key, [{ type: "authorize" }, { type: "submit" }, { type: "hash", txHash: "0xd4" }]);
    const group = state.groups[0]!;
    expect(canTransition(group, { type: "failed", failure: { kind: "error", message: "timeout" } })).toBe(false);
    expect(canTransition(group, { type: "failed", failure: { kind: "rejected", message: "late" } })).toBe(false);
    expect(canTransition(group, { type: "failed", failure: { kind: "reverted", message: "reverted" } })).toBe(true);
    expect(canTransition(group, { type: "authorize" }), "no refund-and-retry double spend").toBe(false);
    expect(() => applyEvent(state, key, { type: "expired" })).toThrow(InvalidTransition);
  });

  it("a wallet rejection before any hash fails the group; an expired authorization can start again", () => {
    let state = checkout();
    const key = state.groups[0]!.keyId;
    state = run(state, key, [{ type: "authorize" }, { type: "submit" }, { type: "failed", failure: { kind: "rejected", message: "denied" } }]);
    expect(state.groups[0]!.status).toBe("failed");
    state = run(state, key, [{ type: "authorize" }, { type: "expired" }, { type: "authorize" }]);
    expect(state.groups[0]).toMatchObject({ status: "authorizing", attempts: 3, failure: null });
  });
});

describe("groupSent", () => {
  const HASH = "0xd4";
  it.each<[string, GroupEvent[], boolean]>([
    ["being authorized", [{ type: "authorize" }], false],
    ["handed to the wallet, which hasn't answered", [{ type: "authorize" }, { type: "submit" }], false],
    ["declined", [{ type: "authorize" }, { type: "submit" }, { type: "failed", failure: { kind: "rejected", message: "Declined" } }], false],
    ["with a hash", [{ type: "authorize" }, { type: "submit" }, { type: "hash", txHash: HASH }], true],
    ["seen on its way, with no hash told", [{ type: "authorize" }, { type: "submit" }, { type: "observed" }], true],
    ["confirmed, with no hash told", [{ type: "authorize" }, { type: "submit" }, { type: "confirmed" }], true],
  ])("%s", (_, events, sent) => {
    const state = checkout();
    const { keyId } = state.groups[0]!;
    expect(groupSent(run(state, keyId, events).groups[0]!)).toBe(sent);
  });
});

it("a group's every change is later than its last one, on a clock that stands still or goes back", () => {
  const state = checkout();
  const { keyId, updatedAt } = state.groups[0]!;
  const authorizing = applyEvent(state, keyId, { type: "authorize" }, updatedAt);
  const failed = applyEvent(authorizing, keyId, { type: "failed", failure: { kind: "rejected", message: "Declined" } }, updatedAt - 50);
  const again = applyEvent(failed, keyId, { type: "authorize" }, updatedAt);
  const resumed = prepareResume(again, updatedAt);
  expect([authorizing, failed, again, resumed].map((s) => s.groups[0]!.updatedAt - updatedAt)).toEqual([1, 2, 3, 4]);
});
