// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { profileStateMock } from "@/data/lib/catalyst/social/profile.test-utils";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { PROFILE_UNKNOWN_TITLE } from "@/features/auth/setup/profile-gate";

import AuthCallbackRoute from "./auth.callback";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});
vi.mock("@/features/auth/login/MagicCallback", () => ({ default: () => <p>magic callback</p> }));
const SIGNER = `0x${"cd".repeat(20)}`;
const auth = vi.hoisted(() => ({ completeInAppSession: vi.fn(), error: null }));
vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => auth }));
vi.mock("@/data/lib/auth/thirdweb/index", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/thirdweb/index")>()),
  getWalletForToken: vi.fn<typeof import("@/data/lib/auth/thirdweb/index").getWalletForToken>(async () => SIGNER),
}));
vi.mock("@/data/lib/auth/session-change", async (original) => ({
  ...(await original<typeof import("@/data/lib/auth/session-change")>()),
  postAuthCallback: vi.fn<typeof import("@/data/lib/auth/session-change").postAuthCallback>(async () => null),
}));

function Landed() {
  const { pathname, search } = useLocation();
  return <p>landed on {`${pathname}${search}`}</p>;
}

function at(search: string) {
  vi.stubGlobal("location", { href: `http://localhost:3000/auth/callback${search}`, origin: "http://localhost:3000", search });
  const router = createMemoryRouter(
    [
      { id: "callback", path: "/auth/callback", Component: AuthCallbackRoute as never },
      { path: "*", Component: Landed },
    ],
    {
      initialEntries: [`/auth/callback${search}`],
      hydrationData: { loaderData: { callback: { magicApiKey: "pk_example123", onboardingToExplorer: false, daoPeer: "https://peer.decentraland.org" } } },
    },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const RESULT = encodeURIComponent(JSON.stringify({ storedToken: { jwtToken: "jwt" } }));
const inApp = (next: string) => `?next=${encodeURIComponent(next)}&authResult=${RESULT}`;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
});

describe("the in-app wallet's return, once signed in", () => {
  const signedIn = () => auth.completeInAppSession.mockResolvedValueOnce({ signer: SIGNER } as AuthIdentity);

  it("goes on to its target with a named profile", async () => {
    signedIn();
    at(inApp("/shop"));
    expect(await screen.findByText("landed on /shop")).toBeTruthy();
  });

  it("sends an account without a named profile to the setup, which comes back to the target", async () => {
    profileStateMock.mockResolvedValueOnce("incomplete");
    signedIn();
    at(inApp("/shop"));
    expect(await screen.findByText("landed on /auth/quick-setup?redirectTo=%2Fshop")).toBeTruthy();
  });

  it("stops on its own heading when the profile can't be read, and Try again checks it again", async () => {
    profileStateMock.mockResolvedValueOnce("unknown");
    signedIn();
    at(inApp("/shop"));
    expect(await screen.findByRole("heading", { name: PROFILE_UNKNOWN_TITLE })).toBeTruthy();
    expect(screen.queryByText("Sign-in failed")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("landed on /shop")).toBeTruthy();
  });

  it("goes nowhere once the page is gone while the profile was checked", async () => {
    let answer: (state: "complete") => void = () => {};
    profileStateMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    signedIn();
    const router = at(inApp("/shop"));
    await waitFor(() => expect(profileStateMock).toHaveBeenCalledWith(SIGNER, expect.objectContaining({ signal: expect.any(AbortSignal) })));
    cleanup();
    await act(async () => answer("complete"));
    expect(router.state.location.pathname).toBe("/auth/callback");
  });

  it("leaves the profile to an app that makes it", async () => {
    signedIn();
    at(inApp("/auth/requests/abc?targetConfigId=ios"));
    expect(await screen.findByText("landed on /auth/requests/abc?targetConfigId=ios")).toBeTruthy();
    expect(profileStateMock).not.toHaveBeenCalled();
  });
});
