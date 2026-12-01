// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  claimRelayedSubmission,
  forgetRelayedSubmission,
  readRelayedSubmission,
  settleRelayedSubmission,
} from "./auth-relayed-submissions";

const REQUEST = "123e4567-e89b-42d3-a456-426614174000";
const SENDER = "0x1234567890abcdef1234567890abcdef12345678";
const HASH = `0x${"cd".repeat(32)}`;

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a relayed submission's record", () => {
  it("is claimed once per request, before the call is posted, and kept until it is forgotten", () => {
    expect(readRelayedSubmission(REQUEST)).toBeNull();
    expect(claimRelayedSubmission(REQUEST, SENDER)).toBe("claimed");
    expect(readRelayedSubmission(REQUEST)).toEqual({ sender: SENDER, outcome: null });
    // A second attempt, from this tab or another, finds it and sends nothing.
    expect(claimRelayedSubmission(REQUEST, SENDER)).toBe("taken");
    expect(claimRelayedSubmission("another-request", SENDER)).toBe("claimed");

    settleRelayedSubmission(REQUEST, SENDER, { result: HASH });
    expect(readRelayedSubmission(REQUEST)).toEqual({ sender: SENDER, outcome: { result: HASH } });
    forgetRelayedSubmission(REQUEST);
    expect(readRelayedSubmission(REQUEST)).toBeNull();
  });

  it("can't be claimed where it can't be stored, so the call isn't posted", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    expect(claimRelayedSubmission(REQUEST, SENDER)).toBe("unavailable");
    expect(readRelayedSubmission(REQUEST)).toBeNull();
  });

  it("reads as a submission whose outcome is unknown when what it holds can't be read", () => {
    localStorage.setItem(`dcl:auth:relayed-call:v1:${REQUEST}`, "{not json");
    expect(readRelayedSubmission(REQUEST)).toEqual({ sender: "", outcome: null });
    localStorage.setItem(`dcl:auth:relayed-call:v1:${REQUEST}`, JSON.stringify({ sender: SENDER, outcome: { error: "lost" } }));
    expect(readRelayedSubmission(REQUEST)).toEqual({ sender: SENDER, outcome: null });
  });
});
