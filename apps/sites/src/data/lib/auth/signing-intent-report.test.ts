import { afterEach, describe, expect, it, vi } from "vitest";

import { reportIntentMismatch } from "@shop/market/lib/intentReports";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { track } from "@/core/lib/telemetry/track";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { installSigningIntentReporter, reportSigningIntentMismatch } from "./signing-intent-report";

vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/core/lib/telemetry/page-view", () => ({ lookupSession: vi.fn(async () => ({ sid: "sid-example" })) }));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("when a browser wallet is asked for something other than what the account confirmed", () => {
  afterEach(() => {
    vi.mocked(track).mockClear();
  });

  it("should send one signing_intent_mismatch event with the three names and nothing else", async () => {
    reportSigningIntentMismatch({ intent: "listing", kind: "trade", reason: "received" }, async () => ({ sid: "sid-example" }));
    await flush();
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith(
      "signing_intent_mismatch",
      { intent_kind: "listing", typed_kind: "trade", reason: "received" },
      { sid: "sid-example" },
    );
  });

  it("should send nothing without a session, and nothing when the lookup fails", async () => {
    reportSigningIntentMismatch({ intent: "bid", kind: "trade", reason: "sent" }, async () => null);
    reportSigningIntentMismatch({ intent: "bid", kind: "trade", reason: "sent" }, async () => {
      throw new Error("offline");
    });
    await flush();
    expect(track).not.toHaveBeenCalled();
  });

  it("should count a purchase's and a NAME's mismatch with values the telemetry contract accepts", async () => {
    const uninstall = installSigningIntentReporter();
    reportIntentMismatch({ intent: "purchase", kind: "purchase", reason: "units" });
    reportIntentMismatch({ intent: "purchase", kind: "purchase", reason: "credits" });
    reportIntentMismatch({ intent: "purchase", kind: "purchase", reason: "intent" });
    reportIntentMismatch({ intent: "name", kind: "purchase", reason: "credits" });
    await flush();
    uninstall();
    const sent = vi.mocked(track).mock.calls.map(([, props]) => props);
    expect(sent).toEqual([
      { intent_kind: "purchase", typed_kind: "purchase", reason: "units" },
      { intent_kind: "purchase", typed_kind: "purchase", reason: "credits" },
      { intent_kind: "purchase", typed_kind: "purchase", reason: "intent" },
      { intent_kind: "name", typed_kind: "purchase", reason: "credits" },
    ]);
    for (const props of sent) expect(validateEventAgainst(generatedContract as TelemetryContract, "signing_intent_mismatch", props)).toEqual([]);
  });

  it("should count an operator grant's mismatch, for each reason its check gives, with values the telemetry contract accepts", async () => {
    const uninstall = installSigningIntentReporter();
    // The reasons a grant's own check gives; `kind` comes only from typed data that isn't a grant.
    const reasons = ["intent", "call", "domain", "from", "message", "types"] as const;
    for (const reason of reasons) reportIntentMismatch({ intent: "operatorGrant", kind: "grant", reason });
    // Another operation's typed data asked under a grant's confirmation, and a grant asked under another operation's.
    reportIntentMismatch({ intent: "operatorGrant", kind: "transfer", reason: "kind" });
    reportIntentMismatch({ intent: "listing", kind: "grant", reason: "kind" });
    await flush();
    uninstall();
    const sent = vi.mocked(track).mock.calls.map(([, props]) => props);
    expect(sent).toEqual([
      ...reasons.map((reason) => ({ intent_kind: "operatorGrant", typed_kind: "grant", reason })),
      { intent_kind: "operatorGrant", typed_kind: "transfer", reason: "kind" },
      { intent_kind: "listing", typed_kind: "grant", reason: "kind" },
    ]);
    for (const props of sent) expect(validateEventAgainst(generatedContract as TelemetryContract, "signing_intent_mismatch", props)).toEqual([]);
  });

  it("should count what the library reports once installed, and stop once uninstalled", async () => {
    const uninstall = installSigningIntentReporter();
    reportIntentMismatch({ intent: "transfer", kind: "transfer", reason: "call" });
    await flush();
    expect(track).toHaveBeenCalledWith(
      "signing_intent_mismatch",
      { intent_kind: "transfer", typed_kind: "transfer", reason: "call" },
      { sid: "sid-example" },
    );
    uninstall();
    reportIntentMismatch({ intent: "transfer", kind: "transfer", reason: "call" });
    await flush();
    expect(track).toHaveBeenCalledTimes(1);
  });
});
