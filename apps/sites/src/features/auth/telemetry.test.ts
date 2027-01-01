// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThirdwebError, ThirdwebUnreachableError } from "@/data/lib/auth/thirdweb/api";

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
    expect(bodies.map((body) => body.event ?? body.type)).toEqual([
      "Click Login Button",
      ...(method === "email" ? ["OTP Verification Success"] : []),
      "Login Success",
      "identify",
    ]);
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
      ["Login Success", { eth_address: ACCOUNT.toLowerCase(), type: "web3" }],
      ["Login Error", { error: "user_rejected", context: "Browser wallet sign-in" }],
      ["OTP Verification Success", {}],
      ["OTP Verification Failure", { error: "invalid_code" }],
      // A refused code is also a failed sign-in, as upstream's handler counted it.
      ["Login Error", { error: "invalid_code", context: "Email code verification" }],
      ["OTP Resend", {}],
    ]);
    for (const body of bodies) {
      expect(body.writeKey).toBe("auth-key");
      expect(body.anonymousId).toBe("sid-1");
    }
    // Upstream's identifyUser: the wallet is identified once the sign-in succeeds, and named on what follows.
    const [click, success, identify, ...after] = bodies;
    expect(click.userId).toBeUndefined();
    expect(success.userId).toBeUndefined();
    expect(identify).toMatchObject({ type: "identify", userId: ACCOUNT.toLowerCase(), traits: { ethAddress: ACCOUNT.toLowerCase() } });
    for (const body of after) expect(body.userId).toBe(ACCOUNT.toLowerCase());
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
      ["Login Error", { error: "invalid_code", context: "Email code verification" }],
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

  it.each(["Error sending verification code", "Error resending OTP"] as const)("sends '%s' with its category only", (context) => {
    const tracker = authTracker("sid-1");
    tracker.loginError(new ThirdwebError("Failed to send OTP to jane.doe@example.com", 429), context);
    for (const wording of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."]) {
      tracker.loginError(new ThirdwebUnreachableError(`thirdweb request failed: ${wording}`), context);
    }
    tracker.loginError(new ThirdwebUnreachableError("thirdweb request failed: worded some other way"), context);
    tracker.loginError(new ThirdwebError("Sign-in is temporarily unavailable (no thirdweb client id configured).", 0), context);
    tracker.loginError(new ThirdwebError("Failed to send OTP", 500), context);
    expect(tracks()).toEqual([
      ["Login Error", { error: "rate_limited", context }],
      ...Array.from({ length: 4 }, () => ["Login Error", { error: "network", context }]),
      ["Login Error", { error: "unknown", context }],
      ["Login Error", { error: "unknown", context }],
    ]);
    const raw = JSON.stringify(bodies);
    expect(raw).not.toContain("jane.doe");
    expect(raw).not.toContain("Failed to");
  });

  it("sends a new account's accepted terms and saved avatar without its name, e-mail or wallet", () => {
    const tracker = authTracker("sid-1");
    tracker.termsAccepted();
    tracker.avatarSaved({ bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale", wearables: ["urn:w:1"], name: "Ada" } as never);
    expect(tracks()).toEqual([
      ["Terms of service success", { is_guest: false }],
      ["Avatar Edit Success", { is_guest: false, avatar_shape: { bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale", wearables: ["urn:w:1"] } }],
    ]);
    for (const body of bodies) {
      expect(body.writeKey).toBe("auth-key");
      expect(body.userId).toBeUndefined();
    }
  });

  it("names the wallet as upstream did, and carries the method only when asked", () => {
    authTracker("sid-1").loginSuccess(ACCOUNT, "web2", "email");
    expect(bodies.map((b) => b.type)).toEqual(["track", "identify"]);
    expect(bodies[0].properties).toEqual({ eth_address: ACCOUNT.toLowerCase(), type: "web2", method: "email" });
  });

  it("names no account that isn't a wallet address, and identifies none", () => {
    authTracker("sid-1").loginSuccess("jane.doe@example.com", "web2");
    expect(bodies.map((b) => b.type)).toEqual(["track"]);
    expect(bodies[0].properties).toEqual({ type: "web2" });
  });

  it("carries no e-mail anywhere, and the wallet only on the success and its identify", () => {
    const tracker = authTracker("sid-1");
    tracker.loginClick("email", "web2");
    tracker.otpVerified();
    tracker.loginSuccess(ACCOUNT, "web2");
    const raw = JSON.stringify(bodies);
    expect(raw).not.toMatch(/"email"\s*:/);
    const naming = bodies.filter((b) => JSON.stringify(b).toLowerCase().includes(ACCOUNT.slice(2).toLowerCase()));
    expect(naming.map((b) => b.event ?? b.type)).toEqual(["Login Success", "identify"]);
  });

  it("counts the sign-ins that never reached the provider or the app, and the app's handoff", () => {
    const tracker = authTracker("sid-1");
    tracker.loginError(new Error("Failed to fetch"), "Error sending verification code");
    tracker.loginError(new Error("Too many requests"), "Error resending OTP");
    tracker.loginError(new Error("boom"), "App handoff");
    tracker.handoffSucceeded();
    expect(tracks()).toEqual([
      ["Login Error", { error: "network", context: "Error sending verification code" }],
      ["Login Error", { error: "rate_limited", context: "Error resending OTP" }],
      ["Login Error", { error: "unknown", context: "App handoff" }],
      ["Deep link auth success", { type: "success" }],
    ]);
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
    await vi.waitFor(() => expect(bodies).toHaveLength(3));
    expect(bodies.map((b) => b.event ?? b.type)).toEqual(["Click Login Button", "Login Success", "identify"]);
    expect(bodies[0]).toMatchObject({ anonymousId: "sid-9", writeKey: "auth-key" });
    expect(bodies[0].userId).toBeUndefined();
    expect(bodies[2]).toMatchObject({ anonymousId: "sid-9", userId: ACCOUNT.toLowerCase() });
  });

  it("sends at once with the root loader's session, never waiting on a lookup", async () => {
    const { render } = await import("@testing-library/react");
    const { createElement, useEffect } = await import("react");
    const { createRoutesStub } = await import("react-router");
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/internal/session") throw new Error("no lookup expected");
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { useAuthTracker } = await import("./telemetry");
    let sentOnRender = -1;
    function Probe() {
      const tracker = useAuthTracker();
      useEffect(() => {
        tracker.loginSuccess(ACCOUNT, "web2", "google");
        // Before any await: a page that navigates right after its success has already sent it.
        sentOnRender = bodies.length;
      }, [tracker]);
      return null;
    }
    const Stub = createRoutesStub([{ id: "root", path: "/", Component: Probe, loader: () => ({ sid: "sid-root" }) }]);
    render(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: { root: { sid: "sid-root" } } } }));
    await vi.waitFor(() => expect(sentOnRender).toBe(2));
    expect(bodies.map((b) => b.event ?? b.type)).toEqual(["Login Success", "identify"]);
    expect(bodies[0]).toMatchObject({ anonymousId: "sid-root", properties: { method: "google" } });
    expect(fetchMock.mock.calls.some(([url]) => url === "/internal/session")).toBe(false);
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
    tracker.deepLinkSucceeded();
    tracker.loadFailed(new Error("Failed to fetch"));
    tracker.interactionFailed(Object.assign(new Error("User rejected the request."), { code: 4001 }));
    tracker.classified({ stage: "credits_charge_unverified", reason: "unavailable" });
    tracker.reviewRestarted("lookup_unavailable");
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
      ["Deep link auth success", { type: "success" }],
      [
        "Error loading request",
        { error: "network", context: "Error recovering request", browserTime: 1_700_000_000_000, requestType: "Unknown" },
      ],
      ["Login Error", { error: "user_rejected", context: "Wallet interaction" }],
      ["Request classified", { stage: "credits_charge_unverified", reason: "unavailable" }],
      ["Transaction review restarted", { reason: "lookup_unavailable" }],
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
