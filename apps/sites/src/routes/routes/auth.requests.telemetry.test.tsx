// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub, type LoaderFunction } from "react-router";
import { stringToHex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setIdentity } from "@/data/lib/auth/session";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { THIRDWEB_SESSION_KEY } from "@/data/lib/auth/thirdweb";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => ({ disconnect: vi.fn(async () => {}) }) }));
const tracker = vi.hoisted(() => ({
  interaction: vi.fn(),
  classified: vi.fn(),
  approved: vi.fn(),
  denied: vi.fn(),
  outcomeSent: vi.fn(),
  expired: vi.fn(),
  deepLinkFailed: vi.fn(),
  deepLinkOpened: vi.fn(),
  deepLinkSucceeded: vi.fn(),
  loadFailed: vi.fn(),
  interactionFailed: vi.fn(),
  reviewRestarted: vi.fn(),
}));
vi.mock("@/features/auth/telemetry", () => ({ useRequestTracker: () => tracker }));
const handoff = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/data/lib/auth/deeplink-identity", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/deeplink-identity")>()),
  postIdentityHandoff: handoff.post,
}));
vi.mock("../lib/auth-framing", async (original) => ({
  ...(await original<typeof import("../lib/auth-framing")>()),
  isFramed: () => false,
}));

import { getDeepLinkTarget, isDeepLinkFlowEnabled } from "../lib/auth-deeplink";

import AuthRequestRoute from "./auth.requests.$id";

const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";
const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const SIGNATURE = `0x${"ab".repeat(65)}`;

function serve(request: { method: string; params: unknown[] }, lifetimeMs = 120_000) {
  const expiration = new Date(Date.now() + lifetimeMs).toISOString();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (url.endsWith(`/v2/requests/${REQUEST_ID}`)) return json({ expiration, code: 7, sender: ACCOUNT, ...request });
      if (url.endsWith("/validation")) return json({ requiresValidation: false });
      if (url.endsWith("/outcome")) return json({});
      if (url.endsWith("/internal/thirdweb-sign")) return json({ signature: SIGNATURE });
      return json({ error: "unexpected" }, 500);
    }),
  );
  return Date.parse(expiration);
}

function open({ query = "", id = REQUEST_ID }: { query?: string; id?: string } = {}) {
  const path = `/auth/requests/${id}${query ? `?${query}` : ""}`;
  vi.stubGlobal("location", {
    href: `http://localhost${path}`,
    origin: "http://localhost",
    host: "localhost",
    pathname: `/auth/requests/${id}`,
    search: query ? `?${query}` : "",
    hash: "",
    replace: vi.fn(),
    reload: vi.fn(),
  });
  const params = new URLSearchParams(query);
  const loaded = {
    id,
    valid: true,
    host: "localhost",
    loginMethod: "",
    isDeepLink: isDeepLinkFlowEnabled(params),
    deepLinkIdValid: id === REQUEST_ID,
    bridgeOnly: false,
    authRequestId: null,
    authApiUrl: "/auth-api",
    target: getDeepLinkTarget(params),
  };
  const Stub = createRoutesStub([
    { id: "request", path: "/auth/requests/:id", Component: AuthRequestRoute, loader: (() => loaded) as LoaderFunction },
  ]);
  return render(<Stub initialEntries={[path]} hydrationData={{ loaderData: { request: loaded } }} />);
}

function signInWithEmail() {
  setIdentity({
    signer: ACCOUNT,
    ephemeral: { address: "0x2222222222222222222222222222222222222222", privateKey: `0x${"11".repeat(32)}` },
    expiration: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    authChain: [{ type: "SIGNER", payload: ACCOUNT, signature: "" }],
  });
  recordSignIn(ACCOUNT, "managed");
  localStorage.setItem(THIRDWEB_SESSION_KEY, JSON.stringify({ token: "tw-session-token", address: ACCOUNT }));
}

const PERSONAL_SIGN = { method: "personal_sign", params: [stringToHex("Tip 10 MANA to Moira"), ACCOUNT] };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setIdentity(null);
  delete (window as { ethereum?: unknown }).ethereum;
  handoff.post.mockResolvedValue({ identityId: "9b2c1a1e-4c3d-4f5e-8a6b-7c8d9e0f1a2b", expiration: "" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the request page's analytics", () => {
  it("counts a loaded request, what it is, its approval and the outcome the app got", async () => {
    signInWithEmail();
    serve(PERSONAL_SIGN);
    open();
    fireEvent.click(await screen.findByRole("checkbox", { name: /I take full responsibility/ }));
    const approve = screen.getByRole("button", { name: "Approve" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(approve);
    expect(await screen.findByText("Approved")).toBeTruthy();
    await waitFor(() => expect(tracker.outcomeSent).toHaveBeenCalledTimes(1));

    expect(tracker.interaction).toHaveBeenCalledExactlyOnceWith("personal_sign");
    expect(tracker.classified).toHaveBeenCalledExactlyOnceWith({ kind: "personal_sign" });
    expect(tracker.approved).toHaveBeenCalledExactlyOnceWith("personal_sign");
    expect(tracker.outcomeSent).toHaveBeenCalledWith({ sender: ACCOUNT, result: SIGNATURE });
    expect(tracker.denied).not.toHaveBeenCalled();
    expect(tracker.expired).not.toHaveBeenCalled();
  });

  it("counts a decline and the error outcome the app is told", async () => {
    signInWithEmail();
    serve(PERSONAL_SIGN);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByText("You declined the request")).toBeTruthy();
    await waitFor(() => expect(tracker.outcomeSent).toHaveBeenCalledTimes(1));

    expect(tracker.denied).toHaveBeenCalledTimes(1);
    expect(tracker.outcomeSent).toHaveBeenCalledWith({ sender: ACCOUNT, error: { code: -32003, message: "Request rejected" } });
    expect(tracker.approved).not.toHaveBeenCalled();
  });

  it("counts a wallet's refusal as the declined outcome alone, not as a failed sign-in", async () => {
    serve(PERSONAL_SIGN);
    (window as { ethereum?: unknown }).ethereum = {
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ACCOUNT];
        if (method === "personal_sign") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        throw new Error(`unexpected ${method}`);
      }),
    };
    open();
    fireEvent.click(await screen.findByRole("checkbox", { name: /I take full responsibility/ }));
    const approve = screen.getByRole("button", { name: /Approve/ });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(approve);
    await waitFor(() => expect(tracker.outcomeSent).toHaveBeenCalledTimes(1));
    expect(tracker.outcomeSent).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: -32003 }) }));
    expect(tracker.interactionFailed).not.toHaveBeenCalled();
  });

  it("counts a request on screen that runs out of time, once", async () => {
    signInWithEmail();
    const expiresAt = serve(PERSONAL_SIGN, 1_500);
    open();
    expect(await screen.findByText("This request expired", undefined, { timeout: 4_000 })).toBeTruthy();

    expect(tracker.expired).toHaveBeenCalledExactlyOnceWith({ requestTime: expiresAt, timeTheSiteStartedLoading: expect.any(Number) });
  });

  it("counts a deep link whose id isn't valid as a failed deep-link sign-in", async () => {
    serve(PERSONAL_SIGN);
    open({ query: "flow=deeplink", id: "not-a-uuid-123e4567e89b42d3a456" });
    expect(await screen.findByText("Couldn't complete the sign-in")).toBeTruthy();

    expect(tracker.deepLinkFailed).toHaveBeenCalledExactlyOnceWith("invalid_request_id");
    expect(tracker.interaction).not.toHaveBeenCalled();
  });

  it("counts the app opened with the session handed to it, once", async () => {
    signInWithEmail();
    serve(PERSONAL_SIGN);
    open({ query: "flow=deeplink" });
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await screen.findByText("Sign-in successful");

    expect(tracker.deepLinkOpened).toHaveBeenCalledTimes(1);
    expect(tracker.deepLinkSucceeded).toHaveBeenCalledTimes(1);
    expect(tracker.deepLinkFailed).not.toHaveBeenCalled();
  });

  it("counts a request that couldn't be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "down" }), { status: 500 })));
    open();
    expect(await screen.findByText("Couldn't load the request")).toBeTruthy();

    expect(tracker.loadFailed).toHaveBeenCalledTimes(1);
    expect(tracker.interaction).not.toHaveBeenCalled();
  });

  it("counts a session the app couldn't be handed as a failed deep-link sign-in", async () => {
    signInWithEmail();
    serve(PERSONAL_SIGN);
    handoff.post.mockRejectedValue(new Error("Failed to create identity"));
    open({ query: "flow=deeplink" });
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Couldn't complete the sign-in")).toBeTruthy();

    expect(tracker.deepLinkFailed).toHaveBeenCalledExactlyOnceWith("post_identity_failed");
    expect(tracker.deepLinkOpened).not.toHaveBeenCalled();
    expect(tracker.deepLinkSucceeded).not.toHaveBeenCalled();
  });
});
