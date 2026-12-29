// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

vi.mock("@/features/auth/login/MagicCallback", () => ({ default: () => <p>magic callback</p> }));
const getWalletForToken = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/auth/thirdweb/index", () => ({ getWalletForToken }));
const postAuthCallback = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/data/lib/auth/session-change", () => ({ postAuthCallback }));

import AuthCallbackRoute from "./auth.callback";

function at(search: string) {
  const router = createMemoryRouter(
    [
      { id: "callback", path: "/auth/callback", Component: AuthCallbackRoute as never },
      { id: "shop", path: "/shop", Component: () => <p>shop</p> },
    ],
    {
      initialEntries: [`/auth/callback${search}`],
      hydrationData: { loaderData: { callback: { magicApiKey: "pk_example123" } } },
    },
  );
  render(<RouterProvider router={router} />);
  return router;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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

  it.each([
    ["no state", ""],
    ["a state", "&state=0123456789abcdef0123456789abcdef"],
    ["no next", "&state=0123456789abcdef0123456789abcdef", ""],
  ])("signs nobody in from an in-app return that carries a result, with %s", async (_, state, next = "&next=%2Fshop") => {
    const authResult = encodeURIComponent(JSON.stringify({ token: "tok-1" }));
    const router = at(`?authResult=${authResult}${next}${state}`);
    expect(screen.queryByText("magic callback")).toBeNull();
    expect(screen.getByText("This sign-in wasn't started in this tab. Please sign in again.")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getWalletForToken).not.toHaveBeenCalled();
    expect(postAuthCallback).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe("/auth/callback");
  });
});
