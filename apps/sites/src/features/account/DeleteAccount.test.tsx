// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  hasMagicSession: vi.fn(),
  isLoggedIn: vi.fn(),
  signRequest: vi.fn(),
}));
vi.mock("@/data/lib/auth/magic-config", () => ({ magicApiKey: () => "test-key" }));
vi.mock("@/data/lib/auth/magic-session", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/magic-session")>()),
  magicSigningKeyFor: (account: string) => (auth.hasMagicSession(account) ? "test-key" : ""),
  // Magic logged in as the account the page deletes (`ADDRESS`).
  magicClient: async () => ({
    user: { getIdToken: auth.getIdToken, isLoggedIn: auth.isLoggedIn },
    rpcProvider: { request: async ({ method }: { method: string }) => (method === "eth_accounts" ? ["0x1234567890123456789012345678901234567890"] : null) },
  }),
}));
vi.mock("@/data/lib/auth/session", () => ({ getIdentity: auth.getIdentity }));
vi.mock("@/data/lib/auth/signer", () => ({ signRequest: auth.signRequest }));
const chrome = vi.hoisted(() => ({ onSignOut: undefined as (() => void) | undefined, account: "" }));
vi.mock("@dcl/one-ui", async (original) => ({
  ...(await original<typeof import("@dcl/one-ui")>()),
  useChromeAuth: () => ({ onSignOut: chrome.onSignOut, account: chrome.account }),
}));

import { MemoryRouter } from "react-router";

import type { AuthIdentity } from "@/data/lib/auth/types";

import { ACCOUNT_COPY, DELETE_COPY } from "./copy";
import { DeleteAccount } from "./DeleteAccount";

const ADDRESS = "0x1234567890123456789012345678901234567890";
const copy = ACCOUNT_COPY.magicDeletion;
const identity = { signer: ADDRESS } as AuthIdentity;

const nativeShowModal = HTMLDialogElement.prototype.showModal;
const nativeClose = HTMLDialogElement.prototype.close;

describe("DeleteAccount", () => {
  let fetchMock: Mock<typeof fetch>;
  let segment: Array<Record<string, any>>;
  let client: QueryClient;
  let user: ReturnType<typeof userEvent.setup>;
  let onSignOut: Mock<() => void>;

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>();
    segment = [];
    // The page's own session lookup and what leaves for Segment are answered apart from the deletion's request.
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example", userId: ADDRESS, segmentWriteKey: "sites-key-example" }));
      if (!url.startsWith("https://api.segment.io/")) return fetchMock(url, init);
      segment.push(JSON.parse(init!.body as string));
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    client = new QueryClient();
    user = userEvent.setup();
    onSignOut = vi.fn<() => void>();
    chrome.onSignOut = onSignOut;
    chrome.account = ADDRESS;
    // jsdom has no modal dialogs: opening only toggles `open`, so the dialog's role shows.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  afterEach(() => {
    cleanup();
    HTMLDialogElement.prototype.showModal = nativeShowModal;
    HTMLDialogElement.prototype.close = nativeClose;
    client.clear();
    delete (window as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  function show() {
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <DeleteAccount identity={identity} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  describe("when this browser holds no Magic session", () => {
    beforeEach(() => {
      auth.hasMagicSession.mockReturnValue(false);
      show();
    });

    it("should say what is lost and offer no deletion", () => {
      expect(screen.getByText(DELETE_COPY.lostTitle)).toBeTruthy();
      expect(screen.getByText(DELETE_COPY.unavailable)).toBeTruthy();
      expect(screen.queryByRole("button", { name: DELETE_COPY.action })).toBeNull();
    });
  });

  describe("when the top bar is still on another account", () => {
    beforeEach(() => {
      auth.hasMagicSession.mockReturnValue(true);
      chrome.account = "0x1111111111111111111111111111111111111111";
      show();
    });

    it("should offer no deletion, so a sign-out cannot end the other account's session instead", async () => {
      expect(await screen.findByText(DELETE_COPY.unavailable)).toBeTruthy();
      expect(screen.queryByRole("button", { name: DELETE_COPY.action })).toBeNull();
    });
  });

  describe("when a Magic session is active", () => {
    let dialog: HTMLElement;
    let open: HTMLButtonElement;

    beforeEach(async () => {
      auth.hasMagicSession.mockReturnValue(true);
      show();
      open = (await screen.findByRole("button", { name: DELETE_COPY.action })) as HTMLButtonElement;
    });

    it("should keep the deletion locked until the member acknowledges the backup", async () => {
      expect(open.disabled).toBe(true);
      await user.click(screen.getByRole("checkbox", { name: DELETE_COPY.acknowledge }));
      expect(open.disabled).toBe(false);
    });

    describe("and the member acknowledges and asks to delete", () => {
      let confirmButton: HTMLButtonElement;

      beforeEach(async () => {
        await user.click(screen.getByRole("checkbox", { name: DELETE_COPY.acknowledge }));
        await user.click(open);
        dialog = screen.getByRole("dialog", { name: DELETE_COPY.confirmTitle });
        confirmButton = within(dialog).getByRole("button", { name: DELETE_COPY.action }) as HTMLButtonElement;
      });

      it("should keep the confirmation locked until DELETE is typed", async () => {
        expect(confirmButton.disabled).toBe(true);
        await user.type(within(dialog).getByRole("textbox", { name: DELETE_COPY.typeLabel }), "delete");
        expect(confirmButton.disabled).toBe(true);
        await user.clear(within(dialog).getByRole("textbox", { name: DELETE_COPY.typeLabel }));
        await user.type(within(dialog).getByRole("textbox", { name: DELETE_COPY.typeLabel }), "DELETE");
        expect(confirmButton.disabled).toBe(false);
      });

    it("should let the user cancel before requesting a Magic token", async () => {
      await user.click(within(dialog).getByRole("button", { name: copy.cancel }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(auth.getIdToken).not.toHaveBeenCalled();
    });

    describe("and the user confirms", () => {
      beforeEach(() => {
        auth.getIdentity.mockReturnValueOnce({ signer: ADDRESS });
        auth.isLoggedIn.mockResolvedValueOnce(true);
        auth.getIdToken.mockResolvedValueOnce("test-token");
        auth.signRequest.mockResolvedValue({ headers: { "x-identity-metadata": "signed" } });
      });

      async function confirm() {
        await user.type(within(dialog).getByRole("textbox", { name: DELETE_COPY.typeLabel }), "DELETE");
        await user.click(confirmButton);
      }

      describe("and Magic accepts the deletion", () => {
        let response: Response;

        beforeEach(() => {
          response = new Response("{}");
          vi.spyOn(response.body!, "cancel");
          fetchMock.mockResolvedValueOnce(response);
        });

        it("should release the response body and sign the user out", async () => {
          await confirm();
          await waitFor(() => expect(onSignOut).toHaveBeenCalledOnce());
          expect(auth.signRequest).toHaveBeenCalledWith({ signer: ADDRESS }, "DELETE", "/auth-api/accounts", { didToken: "test-token" });
          expect(fetchMock).toHaveBeenCalledWith("/auth-api/accounts", { method: "DELETE", headers: { "x-identity-metadata": "signed" } });
          expect(response.body!.cancel).toHaveBeenCalledOnce();
        });

        it("should send the request and its success with the wallet only as userId", async () => {
          await confirm();
          await waitFor(() => expect(onSignOut).toHaveBeenCalledOnce());
          await waitFor(() => expect(segment.map((message) => message.event)).toEqual(["Delete Account Request", "Delete Account Success"]));
          for (const message of segment) {
            expect(message).toMatchObject({ type: "track", writeKey: "sites-key-example", anonymousId: "sid-example", userId: ADDRESS });
            expect(JSON.stringify(message.properties)).not.toContain(ADDRESS);
          }
        });
      });

      describe("and the connection drops during deletion", () => {
        beforeEach(() => {
          fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        });

        it("should explain the uncertain outcome and keep the user signed in", async () => {
          await confirm();
          expect((await within(dialog).findByRole("alert")).textContent).toContain(copy.unknown);
          expect(onSignOut).not.toHaveBeenCalled();
        });

        it("should send the request and its failure with the message the member is shown", async () => {
          await confirm();
          await waitFor(() => expect(segment.map((message) => message.event)).toEqual(["Delete Account Request", "Delete Account Failure"]));
          expect(segment[1]!.properties.error).toBe(copy.unknown);
          expect(segment[1]).toMatchObject({ anonymousId: "sid-example", userId: ADDRESS });
        });
      });

      describe("and signing fails before dispatch", () => {
        beforeEach(() => {
          auth.signRequest.mockRejectedValueOnce(new Error("Auth identity has expired"));
        });

        it("should surface the signing error before sending the request", async () => {
          await confirm();
          expect((await within(dialog).findByRole("alert")).textContent).toContain("Auth identity has expired");
          expect(fetchMock).not.toHaveBeenCalled();
        });
      });

      const failures = [
        { status: 403, code: "origin_not_allowed", error: "Updated server wording", message: copy.originRefused, support: false },
        { status: 403, code: "token_too_old", error: "Updated server wording", message: copy.forbidden, support: false },
        { status: 403, code: "token_reused", error: "Updated server wording", message: copy.reused, support: false },
        { status: 403, code: "wallet_mismatch", error: "Updated server wording", message: copy.walletMismatch, support: false },
        { status: 403, error: "Account deletion requires a valid signed request", message: copy.signInAgain, support: false },
        { status: 429, error: "Account deletion is busy", message: copy.rateLimited, support: true },
        { status: 502, error: "The outcome of the Magic deletion request is unknown", message: copy.unknown, support: false },
        { status: 504, error: "Gateway Timeout", message: copy.unknown, support: false },
        { status: 503, error: "Account deletion is unavailable", message: copy.unavailable, support: true },
      ];
      for (const { status, code, error, message, support } of failures) {
        describe(`and the relay responds with ${status} "${code ?? error}"`, () => {
          let response: Response;

          beforeEach(() => {
            response = new Response(JSON.stringify({ code, error }), { status });
            fetchMock.mockResolvedValueOnce(response);
          });

          it(`should show its message${support ? " with a support link" : ""} and read the response body`, async () => {
            await confirm();
            const alert = await within(dialog).findByRole("alert");
            expect(alert.textContent).toContain(message);
            expect(within(alert).queryByRole("link", { name: copy.support })?.getAttribute("href") ?? null).toBe(
              support ? copy.supportHref : null,
            );
            expect(response.bodyUsed).toBe(true);
          });
        });
      }
      });
    });
  });
});
