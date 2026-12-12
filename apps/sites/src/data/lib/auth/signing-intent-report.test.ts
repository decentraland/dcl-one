import { afterEach, describe, expect, it, vi } from "vitest";

import { reportIntentMismatch } from "@shop/market/lib/intentReports";

import { track } from "@/core/lib/telemetry/track";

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
