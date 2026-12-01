// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  awaitRelayedSubmission,
  claimRelayedSubmission,
  forgetRelayedSubmission,
  markRelayedSubmissionDelivered,
  readRelayedSubmission,
  settleRelayedSubmission,
  type SubmissionClaim,
} from "./auth-relayed-submissions";
import { installFakeLocks, type FakeLocks } from "./auth-web-locks-fixture";

const REQUEST = "123e4567-e89b-42d3-a456-426614174000";
const SENDER = "0x1234567890abcdef1234567890abcdef12345678";
const HASH = `0x${"cd".repeat(32)}`;
const UNKNOWN = { error: { code: 999, message: "may still go through" } };
const LOCK = `dcl-auth-relay:${REQUEST}`;

let locks: FakeLocks;
const later = () => Date.now() + 60_000;

beforeEach(() => {
  localStorage.clear();
  locks = installFakeLocks();
});

afterEach(() => {
  locks.uninstall();
  vi.restoreAllMocks();
});

function claimed(claim: SubmissionClaim | "taken" | "unavailable"): SubmissionClaim {
  if (typeof claim === "string") throw new Error(`expected a claim, got ${claim}`);
  return claim;
}

describe("a relayed submission's claim", () => {
  it("goes to one page only when two claim at once, and holds the lock until released", async () => {
    const [first, second] = await Promise.all([
      claimRelayedSubmission(REQUEST, SENDER, later()),
      claimRelayedSubmission(REQUEST, SENDER, later()),
    ]);
    expect([first, second].filter((claim) => typeof claim !== "string")).toHaveLength(1);
    expect([first, second]).toContain("taken");
    expect(locks.isHeld(LOCK)).toBe(true);
    expect(readRelayedSubmission(REQUEST)).toMatchObject({ sender: SENDER, outcome: null, delivered: false });
    (typeof first === "string" ? claimed(second) : claimed(first)).release();
    await vi.waitFor(() => expect(locks.isHeld(LOCK)).toBe(false));
  });

  it("is taken while a submission is recorded, delivered or not, until the request expires", async () => {
    const claim = claimed(await claimRelayedSubmission(REQUEST, SENDER, later()));
    settleRelayedSubmission(REQUEST, { result: HASH });
    claim.release();
    expect(await claimRelayedSubmission(REQUEST, SENDER, later())).toBe("taken");
    markRelayedSubmissionDelivered(REQUEST);
    // The delivered record stays as the request's marker: a page that loaded the request earlier can't submit it again.
    expect(readRelayedSubmission(REQUEST)).toMatchObject({ outcome: { result: HASH }, delivered: true });
    expect(await claimRelayedSubmission(REQUEST, SENDER, later())).toBe("taken");

    // Once the request has expired, so has its marker.
    vi.spyOn(Date, "now").mockReturnValue(later() + 1);
    expect(readRelayedSubmission(REQUEST)).toBeNull();
  });

  it("can be claimed again once nothing of the call went out", async () => {
    claimed(await claimRelayedSubmission(REQUEST, SENDER, later())).release();
    forgetRelayedSubmission(REQUEST);
    await vi.waitFor(() => expect(locks.isHeld(LOCK)).toBe(false));
    expect(typeof (await claimRelayedSubmission(REQUEST, SENDER, later()))).toBe("object");
  });

  it("isn't made where the record can't be stored, or the browser has no Web Locks: the call isn't posted", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    expect(await claimRelayedSubmission(REQUEST, SENDER, later())).toBe("unavailable");
    await vi.waitFor(() => expect(locks.isHeld(LOCK)).toBe(false));
    setItem.mockRestore();

    locks.uninstall();
    expect(await claimRelayedSubmission(REQUEST, SENDER, later())).toBe("unavailable");
    expect(readRelayedSubmission(REQUEST)).toBeNull();
  });
});

describe("waiting for another page's submission", () => {
  it("reads the outcome the submitting page records before it lets go", async () => {
    const claim = claimed(await claimRelayedSubmission(REQUEST, SENDER, later()));
    const waiting = awaitRelayedSubmission(REQUEST, 5_000);
    settleRelayedSubmission(REQUEST, { result: HASH });
    claim.release();
    expect(await waiting).toMatchObject({ outcome: { result: HASH } });
  });

  it("finds no outcome when the submitting page went away first, or the wait ended", async () => {
    // A page that never heard back: its record, and no lock.
    claimed(await claimRelayedSubmission(REQUEST, SENDER, later())).release();
    expect(await awaitRelayedSubmission(REQUEST, 5_000)).toMatchObject({ outcome: null });

    const letGo = locks.hold(LOCK);
    await Promise.resolve();
    expect(await awaitRelayedSubmission(REQUEST, 20)).toMatchObject({ outcome: null });
    letGo();
  });

  it("finds nothing when the other page sent nothing and let go", async () => {
    const claim = claimed(await claimRelayedSubmission(REQUEST, SENDER, later()));
    const waiting = awaitRelayedSubmission(REQUEST, 5_000);
    forgetRelayedSubmission(REQUEST);
    claim.release();
    expect(await waiting).toBeNull();
  });
});

describe("a relayed submission's record", () => {
  it("reads as a submission whose outcome is unknown when what it holds can't be read, and is kept", () => {
    localStorage.setItem(`dcl:auth:relayed-call:v1:${REQUEST}`, "{not json");
    expect(readRelayedSubmission(REQUEST)).toEqual({
      sender: "",
      outcome: null,
      delivered: false,
      expiresAt: Number.POSITIVE_INFINITY,
    });
    localStorage.setItem(`dcl:auth:relayed-call:v1:${REQUEST}`, JSON.stringify({ sender: SENDER, outcome: { error: "lost" } }));
    expect(readRelayedSubmission(REQUEST)).toMatchObject({ sender: SENDER, outcome: null, delivered: false });
  });

  it("keeps an unknown outcome, and drops other requests' expired records when a claim is made", async () => {
    localStorage.setItem(
      "dcl:auth:relayed-call:v1:old-request",
      JSON.stringify({ sender: SENDER, outcome: UNKNOWN, delivered: true, expiresAt: Date.now() - 1 }),
    );
    const claim = claimed(await claimRelayedSubmission(REQUEST, SENDER, later()));
    settleRelayedSubmission(REQUEST, UNKNOWN);
    claim.release();
    expect(readRelayedSubmission(REQUEST)).toMatchObject({ outcome: UNKNOWN, delivered: false });
    expect(localStorage.getItem("dcl:auth:relayed-call:v1:old-request")).toBeNull();
  });
});
