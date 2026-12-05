// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub, type LoaderFunction } from "react-router";
import { stringToHex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The profile check every signed-in visit makes first: these accounts have a named profile.
import { profileStateMock } from "@/data/lib/catalyst/social/profile.test-utils";

import type { ProfileState } from "@/data/lib/catalyst/social/profile";
import { setIdentity } from "@/data/lib/auth/session";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { THIRDWEB_SESSION_KEY } from "@/data/lib/auth/thirdweb";

import { getDeepLinkTarget } from "../lib/auth-deeplink";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => ({ disconnect: vi.fn(async () => {}) }) }));

import AuthRequestRoute from "./auth.requests.$id";

const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";
const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const MESSAGE = "Tip 10 MANA to Moira";
const SIGNATURE = `0x${"ab".repeat(65)}`;

type Call = { url: string; method: string; body: unknown };

function serve(request: { method: string; params: unknown[] }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
      calls.push({ url, method, body });
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (url.endsWith(`/v2/requests/${REQUEST_ID}`)) {
        return json({ expiration: new Date(Date.now() + 120_000).toISOString(), code: 7, sender: ACCOUNT, ...request });
      }
      if (url.endsWith("/validation")) return json({ requiresValidation: false });
      if (url.endsWith("/outcome")) return json({});
      if (url.endsWith("/internal/thirdweb-sign")) return json({ signature: SIGNATURE });
      // Decentraland's RPC: no address here is a collection a factory deployed.
      if (url === "/rpc/polygon") {
        const rpc = body as { id: number };
        return json({ jsonrpc: "2.0", id: rpc.id, result: `0x${"0".repeat(64)}` });
      }
      return json({ error: "unexpected" }, 500);
    }),
  );
  return calls;
}

function open() {
  const path = `/auth/requests/${REQUEST_ID}`;
  vi.stubGlobal("location", {
    href: `http://localhost${path}`,
    origin: "http://localhost",
    pathname: path,
    search: "",
    hash: "",
    replace: vi.fn(),
    reload: vi.fn(),
  });
  const loaded = {
    id: REQUEST_ID,
    valid: true,
    host: "localhost",
    loginMethod: "",
    isDeepLink: false,
    deepLinkIdValid: true,
    bridgeOnly: false,
    authRequestId: null,
    authApiUrl: "/auth-api",
    target: getDeepLinkTarget(new URLSearchParams()),
    daoPeer: "https://peer.decentraland.org",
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

async function approve(name = "Approve") {
  const effects = await screen.findByRole("checkbox", { name: /I take full responsibility/ });
  fireEvent.click(effects);
  const button = screen.getByRole("button", { name });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
}

beforeEach(() => {
  localStorage.clear();
  setIdentity(null);
  delete (window as { ethereum?: unknown }).ethereum;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("an email account approves in the page, with no browser wallet", () => {
  it("signs a readable message through the in-app signer and records the outcome", async () => {
    signInWithEmail();
    const calls = serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.queryByText(/No wallet detected/)).toBeNull();

    await approve();
    expect(await screen.findByText("Approved")).toBeTruthy();
    const sign = calls.find((c) => c.url.endsWith("/internal/thirdweb-sign"));
    expect(sign?.body).toMatchObject({ kind: "message", token: "tw-session-token", from: ACCOUNT, message: MESSAGE });
    const outcome = calls.find((c) => c.url.endsWith("/outcome"));
    expect(outcome?.body).toEqual({ sender: ACCOUNT, result: SIGNATURE });
  });

  it("refuses a transaction it can't send, and tells the app instead of leaving it waiting", async () => {
    signInWithEmail();
    const calls = serve({
      method: "eth_sendTransaction",
      params: [{ from: ACCOUNT, to: "0xfef5c99885c3036e591b6e6db52482891834a5f4", value: "0x1", data: "0x" }],
    });
    open();
    await approve();
    expect(await screen.findByText(/can.t send this transaction from here/)).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/internal/thirdweb-sign"))).toBe(false);
    const outcome = calls.find((c) => c.url.endsWith("/outcome"));
    expect(outcome?.body).toMatchObject({ sender: ACCOUNT, error: { code: 4200 } });
  });
});

describe("the session that authorized a page-signed approval", () => {
  const changes: [string, () => void][] = [
    ["the site signs out (another tab)", () => setIdentity(null)],
    ["the in-app session ends", () => localStorage.removeItem(THIRDWEB_SESSION_KEY)],
  ];

  for (const [what, change] of changes) {
    it(`must still hold when the signature is made: ${what} during the validation wait signs nothing`, async () => {
      signInWithEmail();
      let releaseValidation: () => void = () => {};
      let validations = 0;
      const calls: Call[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
          calls.push({ url, method: init?.method ?? "GET", body });
          const json = (value: unknown) =>
            new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
          if (url.endsWith(`/v2/requests/${REQUEST_ID}`)) {
            return json({
              expiration: new Date(Date.now() + 120_000).toISOString(),
              code: 7,
              sender: ACCOUNT,
              method: "personal_sign",
              params: [stringToHex(MESSAGE), ACCOUNT],
            });
          }
          if (url.endsWith("/validation")) {
            validations += 1;
            // The second check, made at approval time, waits until the test lets it answer.
            if (validations > 1) await new Promise<void>((resolve) => (releaseValidation = resolve));
            return json({ requiresValidation: true });
          }
          if (url.endsWith("/outcome")) return json({});
          if (url.endsWith("/internal/thirdweb-sign")) return json({ signature: SIGNATURE });
          return json({ error: "unexpected" });
        }),
      );
      open();
      fireEvent.click(await screen.findByRole("checkbox", { name: /matches the one shown on my device/ }));
      await approve();
      await waitFor(() => expect(validations).toBe(2));

      change();
      releaseValidation();

      expect(await screen.findByText(/changed before signing/)).toBeTruthy();
      expect(calls.some((c) => c.url.endsWith("/internal/thirdweb-sign"))).toBe(false);
      const outcome = calls.find((c) => c.url.endsWith("/outcome"));
      expect(outcome?.body).toMatchObject({ sender: ACCOUNT, error: { code: 4100 } });
      expect((outcome?.body as { result?: unknown }).result).toBeUndefined();
    });
  }
});

describe("the signing account's profile, checked before the request loads or is signed", () => {
  const setup = `/auth/quick-setup?redirectTo=%2Fauth%2Frequests%2F${REQUEST_ID}`;
  const loads = (calls: Call[]) => calls.some((c) => c.url.endsWith(`/v2/requests/${REQUEST_ID}`));
  function later() {
    let answer: (state: ProfileState) => void = () => {};
    profileStateMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    return (state: ProfileState) => answer(state);
  }
  const switches: ((accounts: string[]) => void)[] = [];
  function wallet(accounts: string[]) {
    const request = vi.fn(async ({ method }: { method: string }) => (method === "personal_sign" ? SIGNATURE : accounts));
    const on = (_: string, listener: (accounts: string[]) => void) => switches.push(listener);
    (window as { ethereum?: unknown }).ethereum = { request, on, removeListener: () => {} };
    return request;
  }
  // The site's session, signed in with this browser's wallet as ACCOUNT.
  const signInWithWallet = () => (signInWithEmail(), recordSignIn(ACCOUNT, "web3"));

  it("loads nothing while the browser wallet's account is checked, and sends one without a profile to the setup", async () => {
    const answer = later();
    signInWithWallet();
    wallet([ACCOUNT]);
    const calls = serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    await waitFor(() => expect(profileStateMock).toHaveBeenCalledWith(ACCOUNT, expect.anything()));
    expect(loads(calls)).toBe(false);
    answer("incomplete");
    await waitFor(() => expect(location.replace).toHaveBeenCalledWith(setup));
    expect(loads(calls)).toBe(false);
  });

  it("sends a wallet without a profile that isn't the session's to sign in as itself, once", async () => {
    profileStateMock.mockResolvedValueOnce("incomplete");
    wallet([ACCOUNT]);
    const calls = serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    await waitFor(() => expect(location.replace).toHaveBeenCalledExactlyOnceWith(`/auth/login?redirectTo=%2Fauth%2Frequests%2F${REQUEST_ID}`));
    expect(profileStateMock).toHaveBeenCalledOnce();
    expect(loads(calls)).toBe(false);
  });

  it("follows no account change once the request loads, and checks the new account before it signs", async () => {
    const OTHER = `0x${"ef".repeat(20)}`;
    switches.length = 0;
    const request = wallet([OTHER]);
    serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    const served = fetch;
    let [asked, release] = [false, () => {}];
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith(`/v2/requests/${REQUEST_ID}`)) await (asked = true, held);
      return served(input, init);
    });
    open();
    await waitFor(() => expect(asked).toBe(true));
    act(() => switches.forEach((changed) => changed([ACCOUNT])));
    request.mockImplementation(async ({ method }) => (method === "personal_sign" ? SIGNATURE : [ACCOUNT]));
    release();
    expect(await screen.findByRole("checkbox", { name: /I take full responsibility/ })).toBeTruthy();
    expect(profileStateMock).not.toHaveBeenCalledWith(ACCOUNT, expect.anything());
    await approve("Approve in wallet");
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(location.replace).not.toHaveBeenCalled();
    expect(profileStateMock.mock.calls.filter(([account]) => account === ACCOUNT)).toHaveLength(1);
    const signed = request.mock.calls.findIndex(([call]) => call.method === "personal_sign");
    expect(profileStateMock.mock.invocationCallOrder.at(-1)).toBeLessThan(request.mock.invocationCallOrder[signed]!);
  });

  it("signs nothing for a wallet connected at approval until its account is checked", async () => {
    signInWithWallet();
    const accounts: string[] = [];
    const request = wallet(accounts);
    const calls = serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    fireEvent.click(await screen.findByRole("checkbox", { name: /I take full responsibility/ }));
    const answer = later();
    accounts.push(ACCOUNT);
    const button = screen.getByRole("button", { name: "Approve in wallet" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(profileStateMock).toHaveBeenCalledWith(ACCOUNT, expect.anything()));
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "personal_sign" }));
    answer("incomplete");
    await waitFor(() => expect(location.replace).toHaveBeenCalledWith(setup));
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "personal_sign" }));
    expect(calls.some((c) => c.url.endsWith("/outcome"))).toBe(false);
  });

  it("signs on the first press when the wallet connected at approval reports its account", async () => {
    signInWithWallet();
    const accounts: string[] = [];
    wallet(accounts).mockImplementation(async ({ method }) => {
      if (method === "eth_requestAccounts") (accounts.push(ACCOUNT), switches.forEach((changed) => changed([ACCOUNT])));
      return method === "personal_sign" ? SIGNATURE : accounts;
    });
    serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    await approve("Approve in wallet");
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(profileStateMock).toHaveBeenCalledExactlyOnceWith(ACCOUNT, expect.anything());
  });

  it("offers a retry when the profile can't be read, and loads the request once it is", async () => {
    profileStateMock.mockResolvedValueOnce("unknown");
    signInWithEmail();
    const calls = serve({ method: "personal_sign", params: [stringToHex(MESSAGE), ACCOUNT] });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(loads(calls)).toBe(true);
    expect(profileStateMock).toHaveBeenCalledTimes(2);
  });
});
