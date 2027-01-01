// @vitest-environment jsdom
import type { ReactNode } from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

const auth = vi.hoisted(() => ({
  getIdentity: vi.fn(),
  getIdToken: vi.fn(),
  isLoggedIn: vi.fn(),
  accounts: vi.fn(),
  signRequest: vi.fn(),
}));
vi.mock("@/data/lib/auth/magic-config", () => ({ magicApiKey: () => "test-key" }));
vi.mock("@/data/lib/auth/magic-session", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/magic-session")>()),
  magicClient: async () => ({
    user: { getIdToken: auth.getIdToken, isLoggedIn: auth.isLoggedIn },
    rpcProvider: { request: async ({ method }: { method: string }) => (method === "eth_accounts" ? auth.accounts() : null) },
  }),
}));
vi.mock("@/data/lib/auth/session", () => ({ getIdentity: auth.getIdentity }));
vi.mock("@/data/lib/auth/signer", () => ({ signRequest: auth.signRequest }));
const report = vi.hoisted(() => ({ request: vi.fn(), succeeded: vi.fn(async () => {}), failed: vi.fn(async (_error: unknown) => {}) }));
vi.mock("./accountEvents", () => ({
  reportDeleteAccountRequest: () => {
    report.request();
    return { succeeded: report.succeeded, failed: report.failed };
  },
}));

import { ACCOUNT_COPY } from "./copy";
import { DeletionError, useMagicAccountDeletion } from "./DeleteMagicAccount";

const ADDRESS = "0x1234567890123456789012345678901234567890";
const OTHER = "0x0000000000000000000000000000000000000001";
const copy = ACCOUNT_COPY.magicDeletion;

describe("useMagicAccountDeletion", () => {
  let fetchMock: Mock<typeof fetch>;
  let onDeleted: Mock<() => void>;
  let wrapper: ({ children }: { children: ReactNode }) => ReactNode;

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    onDeleted = vi.fn<() => void>();
    const client = new QueryClient();
    wrapper = ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    auth.getIdentity.mockReturnValue({ signer: ADDRESS });
    auth.isLoggedIn.mockResolvedValue(true);
    auth.accounts.mockReturnValue([ADDRESS]);
    auth.getIdToken.mockResolvedValue("did-token");
    auth.signRequest.mockResolvedValue({ headers: { "x-signed": "yes" } });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function run() {
    const { result } = renderHook(() => useMagicAccountDeletion({ address: ADDRESS, onDeleted }), { wrapper });
    act(() => result.current.mutate());
    return result;
  }

  describe("when the browser session is on another account", () => {
    beforeEach(() => {
      auth.getIdentity.mockReturnValue({ signer: OTHER });
    });

    it("should ask to sign in again without requesting a Magic token or sending the deletion", async () => {
      const result = run();
      await waitFor(() => expect(result.current.error?.message).toBe(copy.signInAgain));
      expect(auth.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onDeleted).not.toHaveBeenCalled();
    });
  });

  describe.each<[string, () => void, string]>([
    ["Magic is no longer signed in", () => auth.isLoggedIn.mockResolvedValue(false), copy.magicSignIn],
    ["Magic holds no account", () => auth.accounts.mockReturnValue([]), copy.magicSignIn],
    ["Magic's login answer isn't exactly true", () => auth.isLoggedIn.mockResolvedValue("yes"), copy.magicSignIn],
    // The token would be the other account's, which the relay refuses as a mismatch: said before it is asked for.
    ["Magic is logged in as another account", () => auth.accounts.mockReturnValue([OTHER]), copy.walletMismatch],
  ])("when %s", (_what, magicSays, message) => {
    beforeEach(magicSays);

    it("should say so without requesting a Magic token or sending the deletion", async () => {
      const result = run();
      await waitFor(() => expect(result.current.error?.message).toBe(message));
      expect(auth.getIdToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onDeleted).not.toHaveBeenCalled();
    });
  });

  describe("when the relay is unavailable", () => {
    beforeEach(() => {
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }));
    });

    it("should fail with a support error and not report the account as deleted", async () => {
      const result = run();
      await waitFor(() => expect(result.current.error).toBeInstanceOf(DeletionError));
      expect(result.current.error?.message).toBe(copy.unavailable);
      expect((result.current.error as DeletionError).support).toBe(true);
      expect(onDeleted).not.toHaveBeenCalled();
    });

    it("should report the request and then its failure with the error the member is shown", async () => {
      const result = run();
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(report.request).toHaveBeenCalledOnce();
      expect(report.failed).toHaveBeenCalledExactlyOnceWith(result.current.error);
      expect(report.succeeded).not.toHaveBeenCalled();
    });
  });

  describe("when the relay deletes the account", () => {
    beforeEach(() => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    });

    it("should send a signed DELETE with the Magic token and report the deletion", async () => {
      const result = run();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(auth.signRequest).toHaveBeenCalledWith({ signer: ADDRESS }, "DELETE", "/auth-api/accounts", { didToken: "did-token" });
      expect(fetchMock).toHaveBeenCalledWith("/auth-api/accounts", { method: "DELETE", headers: { "x-signed": "yes" } });
      expect(onDeleted).toHaveBeenCalledOnce();
    });

    it("should report the request before the deletion is asked for and its success before the account is signed out", async () => {
      const result = run();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(report.request).toHaveBeenCalledOnce();
      expect(report.request.mock.invocationCallOrder[0]).toBeLessThan(auth.getIdToken.mock.invocationCallOrder[0]!);
      expect(report.succeeded).toHaveBeenCalledOnce();
      expect(report.failed).not.toHaveBeenCalled();
      expect(report.succeeded.mock.invocationCallOrder[0]).toBeLessThan(onDeleted.mock.invocationCallOrder[0]!);
    });
  });
});
