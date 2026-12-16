// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

import AccountIndex from "./account._index";

function Where() {
  const { pathname, search } = useLocation();
  return <p>at {pathname + search}</p>;
}

function at(url: string | { pathname: string; search?: string; state: unknown }, desktop: boolean) {
  const listeners = new Set<() => void>();
  const query = vi.fn((media: string) => ({
    media,
    matches: desktop && media === "(min-width: 1024px)",
    addEventListener: (type: string, listener: () => void) => {
      if (type === "change") listeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "change") listeners.delete(listener);
    },
  }));
  function resizeToDesktop() {
    desktop = true;
    act(() => listeners.forEach((listener) => listener()));
  }
  vi.stubGlobal("matchMedia", query);
  const router = createMemoryRouter(
    [
      {
        path: "/account",
        element: (
          <>
            <Where />
            <AccountIndex />
          </>
        ),
      },
      { path: "/account/notifications", element: <Where /> },
      { path: "/account/wallets", element: <Where /> },
    ],
    { initialEntries: [url] },
  );
  render(<RouterProvider router={router} />);
  return { router, query, resizeToDesktop, listeners };
}

describe("/account index", () => {
  let rendered: ReturnType<typeof at>;

  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  describe("when it opens on a desktop", () => {
    describe("and the URL carries a query", () => {
      beforeEach(() => {
        rendered = at("/account?utm=mail", true);
      });

      it("should open notifications keeping the query", async () => {
        expect(await screen.findByText("at /account/notifications?utm=mail")).toBeTruthy();
      });

      it("should leave no /account entry behind", async () => {
        await screen.findByText("at /account/notifications?utm=mail");
        expect(rendered.router.state.historyAction).toBe("REPLACE");
      });
    });

    describe("and the location carries where the settings were entered", () => {
      beforeEach(() => {
        rendered = at({ pathname: "/account", state: { accountEntry: 2 } }, true);
      });

      it("should open notifications", async () => {
        expect(await screen.findByText("at /account/notifications")).toBeTruthy();
      });

      it("should keep where the settings were entered", async () => {
        await screen.findByText("at /account/notifications");
        expect(rendered.router.state.location.state).toEqual({ accountEntry: 2 });
      });
    });
  });

  describe("when the menu widens to desktop", () => {
    beforeEach(() => {
      rendered = at({ pathname: "/account", search: "?utm=mail", state: { accountEntry: 2 } }, false);
      rendered.resizeToDesktop();
    });

    it("should open notifications with the same query", async () => {
      expect(await screen.findByText("at /account/notifications?utm=mail")).toBeTruthy();
    });

    it("should replace the menu and preserve the return location", async () => {
      await screen.findByText("at /account/notifications?utm=mail");
      expect(rendered.router.state.historyAction).toBe("REPLACE");
      expect(rendered.router.state.location.state).toEqual({ accountEntry: 2 });
    });
  });

  describe("when a phone user chooses wallets before widening the window", () => {
    it("should stop watching the menu breakpoint and keep wallets open", async () => {
      rendered = at("/account", false);
      await act(() => rendered.router.navigate("/account/wallets"));
      await screen.findByText("at /account/wallets");
      expect(rendered.listeners.size).toBe(0);
      rendered.resizeToDesktop();
      expect(screen.getByText("at /account/wallets")).toBeTruthy();
    });
  });

  describe("when it opens on a phone", () => {
    beforeEach(() => {
      rendered = at("/account?utm=mail", false);
    });

    it("should query the desktop breakpoint", () => {
      expect(rendered.query).toHaveBeenCalledWith("(min-width: 1024px)");
    });

    it("should stay on the section menu", () => {
      expect(screen.getByText("at /account?utm=mail")).toBeTruthy();
    });
  });
});
