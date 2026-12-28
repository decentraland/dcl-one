// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readProfile } from "@/data/lib/catalyst/initial-profile";
import type { AuthIdentity } from "@/data/lib/auth/types";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});
vi.mock("@/data/lib/catalyst/initial-profile", async importOriginal => ({
  ...await importOriginal<typeof import("@/data/lib/catalyst/initial-profile")>(),
  readProfile: vi.fn(async () => ({ metadata: { avatars: [{ name: "Player" }] } })),
}));

vi.mock("@/features/auth/login/MagicCallback", () => ({ default: () => <p>magic callback</p> }));
const completeInAppSession = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => ({ completeInAppSession, error: null }) }));
const getWalletForToken = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/auth/thirdweb/index", () => ({ getWalletForToken }));
const postAuthCallback = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/data/lib/auth/session-change", () => ({ postAuthCallback }));
const attribute = vi.hoisted(() => vi.fn(async () => false));
vi.mock("@/data/lib/catalyst/social/referrals", async (original) => ({
  ...(await original<typeof import("@/data/lib/catalyst/social/referrals")>()),
  attributeInvitedSignIn: attribute,
}));

import { beginInAppReturn } from "@/features/auth/login/in-app-return";

import AuthCallbackRoute from "./auth.callback";

function at(search: string) {
  const router = createMemoryRouter(
    [
      { id: "callback", path: "/auth/callback", Component: AuthCallbackRoute as never },
      { id: "setup", path: "/auth/quick-setup", Component: () => <p>setup</p> },
      { id: "download", path: "/download", Component: () => <p>downloaded</p> },
    ],
    {
      initialEntries: [`/auth/callback${search}`],
      hydrationData: { loaderData: { callback: { magicApiKey: "pk_example123" } } },
    },
  );
  render(<RouterProvider router={router} />);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  sessionStorage.clear();
});

describe("the sign-in callback", () => {
  it("hands Magic's return, which carries only its state, to Magic", () => {
    at("?state=abc&magic_oauth_request_id=1");
    expect(screen.getByText("magic callback")).toBeTruthy();
  });

  it("keeps an in-app return that came back without a result on its own message", () => {
    at("?next=%2Fshop");
    expect(screen.queryByText("magic callback")).toBeNull();
    expect(screen.getByText("Sign-in didn't return a result. Please try again.")).toBeTruthy();
  });

  it.each([true, false])("attributes an invite and routes an in-app sign-in (new=%s)", async isNew => {
    if (isNew) attribute.mockResolvedValueOnce(true);
    const inviter = "0xabcdef0123456789abcdef0123456789abcdef01";
    const identity: AuthIdentity = {
      signer: "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295",
      ephemeral: { address: `0x${"c".repeat(40)}`, privateKey: `0x${"12".repeat(32)}` },
      expiration: "2999-01-01T00:00:00.000Z",
      authChain: [],
    };
    getWalletForToken.mockResolvedValueOnce(identity.signer);
    completeInAppSession.mockResolvedValueOnce(identity);
    const authResult = encodeURIComponent(JSON.stringify({ token: "tok-1" }));
    const next = encodeURIComponent(`/download?referrer=${inviter}`);
    at(`?authResult=${authResult}&next=${next}&state=${beginInAppReturn()}`);
    await waitFor(() => expect(screen.getByText(isNew ? "setup" : "downloaded")).toBeTruthy());
    if (isNew) expect(readProfile).not.toHaveBeenCalled();
    expect(attribute).toHaveBeenCalledWith(identity, inviter, { signal: undefined });
  });

  describe("when an in-app return carries a result", () => {
    const authResult = encodeURIComponent(JSON.stringify({ token: "tok-1" }));
    const refused = "This sign-in wasn't started in this tab. Please sign in again.";

    it.each([
      ["no state", () => ""],
      ["a state this tab did not start", () => "&state=0123456789abcdef0123456789abcdef"],
      ["another state than the one this tab started", () => (beginInAppReturn(), "&state=0123456789abcdef0123456789abcdef")],
    ])("signs nobody in with %s", async (_, state) => {
      at(`?authResult=${authResult}&next=%2Fshop${state()}`);
      expect(await screen.findByText(refused)).toBeTruthy();
      expect(getWalletForToken).not.toHaveBeenCalled();
      expect(completeInAppSession).not.toHaveBeenCalled();
      expect(postAuthCallback).not.toHaveBeenCalled();
    });

    it("finishes the return of the sign-in this tab started only once", async () => {
      const state = beginInAppReturn();
      at(`?authResult=${authResult}&next=%2Fshop&state=${state}`);
      await waitFor(() => expect(getWalletForToken).toHaveBeenCalledWith("tok-1"));
      cleanup();
      getWalletForToken.mockClear();
      at(`?authResult=${authResult}&next=%2Fshop&state=${state}`);
      expect(await screen.findByText(refused)).toBeTruthy();
      expect(getWalletForToken).not.toHaveBeenCalled();
    });

    it("reads no token from a result that is not one", async () => {
      at(`?authResult=${encodeURIComponent(JSON.stringify({ token: { a: 1 } }))}&state=${beginInAppReturn()}`);
      expect(await screen.findByText("Couldn't read the sign-in result. Please try again.")).toBeTruthy();
      expect(getWalletForToken).not.toHaveBeenCalled();
    });
  });
});
