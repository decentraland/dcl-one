// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authTracker, reportUnexpectedFailure, requestTracker } from "./telemetry";

const ACCOUNT = "0x4E9C4A2502FDF71E93ED8ED6CA9DDBD891D6F295";

let bodies: Array<Record<string, any>>;

beforeEach(() => {
  bodies = [];
  window.__DCL_PUBLIC__ = { AUTH_SEGMENT_WRITE_KEY: "auth-key", SEGMENT_WRITE_KEY: "sites-key" } as never;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__DCL_PUBLIC__;
});

const tracks = () => bodies.filter((b) => b.type === "track").map((b) => [b.event, b.properties]);

describe("authTracker", () => {
  it.each([
    ["metamask", "web3"],
    ["email", "web2"],
    ["google", "web2"],
  ] as const)("%s sign-in emits ordinary analytics without checkpoint progress", (method, type) => {
    const tracker = authTracker("sid-1");
    tracker.loginClick(method, type);
    if (method === "email") tracker.otpVerified();
    tracker.loginSuccess(ACCOUNT, type);
    expect(bodies.map((body) => body.event)).toEqual([
      "Click Login Button",
      ...(method === "email" ? ["OTP Verification Success"] : []),
      "Login Success",
    ]);
    expect(JSON.stringify(bodies).toLowerCase()).not.toContain(ACCOUNT.slice(2).toLowerCase());
    for (const body of bodies) expect(body.userId).toBeUndefined();
  });

  it("sends upstream's sign-in events, with their names and properties, to the auth source", () => {
    const tracker = authTracker("sid-1");
    tracker.loginClick("metamask", "web3");
    tracker.loginSuccess(ACCOUNT, "web3");
    tracker.loginError(Object.assign(new Error("User rejected the request."), { code: 4001 }), "Browser wallet sign-in");
    tracker.otpVerified();
    tracker.otpFailed(new Error("The code is wrong"));
    tracker.otpResent();
    expect(tracks()).toEqual([
      ["Click Login Button", { method: "metamask", type: "web3" }],
      ["Login Success", { type: "web3" }],
      ["Login Error", { error: "user_rejected", context: "Browser wallet sign-in" }],
      ["OTP Verification Success", {}],
      ["OTP Verification Failure", { error: "invalid_code" }],
      ["OTP Resend", {}],
    ]);
    for (const body of bodies) {
      expect(body.writeKey).toBe("auth-key");
      expect(body.anonymousId).toBe("sid-1");
      expect(body.userId).toBeUndefined();
    }
  });

  it("sends a failure as its category only: no provider text, e-mail or address leaves the page", () => {
    const tracker = authTracker("sid-1");
    const email = "jane.doe@example.com";
    tracker.otpFailed(new Error(`Invalid code for ${email}, try again`));
    tracker.loginError(new Error(`OAuth error: account ${email} is not allowed`), "Social sign-in return");
    tracker.loginError(new Error(`execution reverted: ${ACCOUNT} has no balance`), "WalletConnect sign-in");
    tracker.loginError(new Error("Failed to fetch"), "Social sign-in");
    tracker.loginError({ name: "TimeoutError", message: `timed out for ${ACCOUNT}` }, "Browser wallet sign-in");
    tracker.loginError(`Too many requests from ${email}`, "Social sign-in");
    tracker.loginError(null, "Social sign-in");
    expect(tracks()).toEqual([
      ["OTP Verification Failure", { error: "invalid_code" }],
      ["Login Error", { error: "unknown", context: "Social sign-in return" }],
      ["Login Error", { error: "unknown", context: "WalletConnect sign-in" }],
      ["Login Error", { error: "network", context: "Social sign-in" }],
      ["Login Error", { error: "timeout", context: "Browser wallet sign-in" }],
      ["Login Error", { error: "rate_limited", context: "Social sign-in" }],
      ["Login Error", { error: "unknown", context: "Social sign-in" }],
    ]);
    const raw = JSON.stringify(bodies).toLowerCase();
    expect(raw).not.toContain("jane.doe");
    expect(raw).not.toContain(ACCOUNT.slice(2).toLowerCase());
  });

  it("names no account and identifies none, and carries the method only when asked", () => {
    authTracker("sid-1").loginSuccess(ACCOUNT, "web2", "email");
    expect(bodies.map((b) => b.type)).toEqual(["track"]);
    expect(bodies[0].properties).toEqual({ type: "web2", method: "email" });
  });

  it("carries no wallet and no e-mail anywhere", () => {
    const tracker = authTracker("sid-1");
    tracker.loginClick("email", "web2");
    tracker.otpVerified();
    tracker.loginSuccess(ACCOUNT, "web2");
    const raw = JSON.stringify(bodies);
    expect(raw).not.toMatch(/"email"\s*:/);
    expect(raw.toLowerCase()).not.toContain(ACCOUNT.slice(2).toLowerCase());
  });

  it("sends nothing without a session id, or without the auth source's key", () => {
    authTracker("").loginSuccess(ACCOUNT, "web3");
    expect(bodies).toHaveLength(0);
    window.__DCL_PUBLIC__ = { SEGMENT_WRITE_KEY: "sites-key" } as never;
    authTracker("sid-1").loginSuccess(ACCOUNT, "web3");
    expect(bodies).toHaveLength(0);
  });
});

describe("useAuthTracker", () => {
  it("sends in order once the visitor's session is known, as that session's anonymous id and wallet", async () => {
    const { renderHook } = await import("@testing-library/react");
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/internal/session") return new Promise<Response>((resolve) => (answer = resolve));
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 200 });
      }),
    );
    const { useAuthTracker } = await import("./telemetry");
    const { result } = renderHook(() => useAuthTracker());
    result.current.loginClick("metamask", "web3");
    result.current.loginSuccess(ACCOUNT, "web3");
    expect(bodies).toHaveLength(0);
    answer(new Response(JSON.stringify({ sid: "sid-9", userId: ACCOUNT.toLowerCase() }), { status: 200 }));
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies.map((b) => b.event)).toEqual(["Click Login Button", "Login Success"]);
    expect(bodies[0]).toMatchObject({ anonymousId: "sid-9", writeKey: "auth-key" });
    // The session's wallet stays out: the auth source names none.
    expect(JSON.stringify(bodies).toLowerCase()).not.toContain(ACCOUNT.slice(2).toLowerCase());
  });

  it("sends nothing when there is no session to send as", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === "/internal/session" ? new Response(null, { status: 500 }) : new Response(null))));
    const { renderHook } = await import("@testing-library/react");
    const { useAuthTracker } = await import("./telemetry");
    const { result } = renderHook(() => useAuthTracker());
    result.current.loginSuccess(ACCOUNT, "web3");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies).toHaveLength(0);
  });
});

describe("requestTracker", () => {
  it("sends upstream's request events, with their names and properties, to the auth source", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const tracker = requestTracker("sid-1");
    tracker.interaction("eth_sendTransaction");
    tracker.classified({ kind: "dcl_transaction", contractName: "MANA", functionName: "transfer", relayed: true, branded: "tip" });
    tracker.approved("eth_sendTransaction");
    tracker.outcomeSent({ result: `0x${"cd".repeat(32)}` });
    tracker.denied();
    tracker.outcomeSent({ error: { code: -32003, message: "Request rejected" } });
    tracker.expired({ requestTime: 1_699_999_999_000, timeTheSiteStartedLoading: 1_699_999_000_000 });
    tracker.deepLinkFailed("post_identity_failed");
    tracker.deepLinkOpened();
    vi.restoreAllMocks();
    expect(tracks()).toEqual([
      ["Request interaction", { type: "Wallet interaction", requestType: "eth_sendTransaction" }],
      [
        "Request classified",
        { kind: "dcl_transaction", contractName: "MANA", functionName: "transfer", relayed: true, branded: "tip" },
      ],
      ["Click Button", { action: "Approve Wallet Interaction", method: "eth_sendTransaction" }],
      ["Request outcome sent successfully", { type: "success", method: "outcome_send" }],
      ["Click Button", { action: "Deny Wallet Interaction" }],
      ["Request outcome sent with error", { type: "failed", method: "outcome_send", error: "user_rejected" }],
      [
        "Expired request",
        { browserTime: 1_700_000_000_000, requestTime: 1_699_999_999_000, timeTheSiteStartedLoading: 1_699_999_000_000 },
      ],
      ["Deep link auth failed", { reason: "post_identity_failed" }],
      ["Click Button", { action: "Identity Deep Link Opened" }],
    ]);
    for (const body of bodies) {
      expect(body.writeKey).toBe("auth-key");
      expect(body.anonymousId).toBe("sid-1");
      expect(body.userId).toBeUndefined();
    }
  });

  it("sends an outcome's error as its category: neither the signature nor a wallet's text leaves the page", () => {
    const signature = `0x${"cd".repeat(65)}`;
    requestTracker("sid-1").outcomeSent({ result: signature });
    requestTracker("sid-1").outcomeSent({ error: { code: -32000, message: `insufficient funds for ${ACCOUNT}` } });
    expect(tracks()[1]).toEqual(["Request outcome sent with error", { type: "failed", method: "outcome_send", error: "unknown" }]);
    const raw = JSON.stringify(bodies).toLowerCase();
    expect(raw).not.toContain("cdcdcd");
    expect(raw).not.toContain(ACCOUNT.slice(2).toLowerCase());
  });

  it("sends nothing without a session id", () => {
    requestTracker("").interaction("personal_sign");
    expect(bodies).toHaveLength(0);
  });
});

describe("reportUnexpectedFailure", () => {
  it("reports a failure nobody expects by where, its category, name and code, never its text", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    reportUnexpectedFailure(Object.assign(new TypeError(`Cannot read jane.doe@example.com of ${ACCOUNT}`), { code: -32603 }), "Social sign-in");
    reportUnexpectedFailure({ name: "Weird name with spaces jane.doe@example.com", code: { nested: true } }, "WalletConnect sign-in");
    reportUnexpectedFailure(new Error("Social sign-in is not configured on this site."), "Social sign-in");
    expect(logged.mock.calls).toEqual([
      ["[auth] unexpected failure in Social sign-in (unknown): TypeError (code -32603)"],
      ["[auth] unexpected failure in WalletConnect sign-in (unknown): object"],
      ["[auth] unexpected failure in Social sign-in (not_configured): Error"],
    ]);
    logged.mockRestore();
  });

  it("never reports a wallet address or a request id put in a failure's name or code", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = "3f2b8c1e-9d4a-4b6f-8e2a-1c5d7f9a0b3e";
    reportUnexpectedFailure({ name: ACCOUNT, code: id }, "Social sign-in");
    reportUnexpectedFailure({ name: id, code: ACCOUNT }, "Social sign-in");
    reportUnexpectedFailure({ name: "ProviderError", code: "SERVER_ERROR" }, "Social sign-in");
    reportUnexpectedFailure({ name: "ProviderError", code: 12_345_678_901 }, "Social sign-in");
    expect(logged.mock.calls).toEqual([
      ["[auth] unexpected failure in Social sign-in (unknown): object"],
      ["[auth] unexpected failure in Social sign-in (unknown): object"],
      ["[auth] unexpected failure in Social sign-in (unknown): ProviderError (code SERVER_ERROR)"],
      ["[auth] unexpected failure in Social sign-in (unknown): ProviderError"],
    ]);
    logged.mockRestore();
  });

  it("leaves out what a person or their device causes: a refusal, a locked wallet, the network, a wrong code", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    reportUnexpectedFailure(Object.assign(new Error("User rejected the request."), { code: 4001 }), "Browser wallet sign-in");
    reportUnexpectedFailure({ name: "ErrorUnlockingWallet" }, "Browser wallet sign-in");
    reportUnexpectedFailure(new Error("Failed to fetch"), "Social sign-in");
    reportUnexpectedFailure(new Error("Invalid code"), "Email code");
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});
