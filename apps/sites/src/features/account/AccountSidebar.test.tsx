// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});
const magic = vi.hoisted(() => ({ key: "test-key", session: vi.fn<(account: string) => boolean>() }));
vi.mock("@/data/lib/auth/magic-config", () => ({ magicApiKey: () => magic.key }));
vi.mock("@/data/lib/auth/magic-session", () => ({
  magicSigningKeyFor: (account: string) => (magic.session(account) ? magic.key : ""),
}));

import { ChromeAuthContext, type ChromeAuth } from "@dcl/one-ui";

import { AccountSidebar } from "./AccountSidebar";

const ADDRESS = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const OTHER = "0x1111111111111111111111111111111111111111";

function show(account = ADDRESS, creditsSettings = true) {
  const chrome: ChromeAuth = { signedIn: true, account, mana: "", name: "", committee: false, onSignOut: () => {} };
  return render(
    <MemoryRouter>
      <ChromeAuthContext.Provider value={chrome}>
        <AccountSidebar address={ADDRESS} active="wallets" creditsSettings={creditsSettings} linkState={{ accountEntry: 0 }} />
      </ChromeAuthContext.Provider>
    </MemoryRouter>,
  );
}

const link = (name: string) => screen.queryByRole("link", { name });

beforeEach(() => {
  magic.key = "test-key";
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("AccountSidebar", () => {
  describe("when this browser holds a Magic session for the account shown", () => {
    beforeEach(() => {
      magic.session.mockReturnValue(true);
      show();
    });

    it("should ask whether the account shown signed in through Magic", () => {
      expect(magic.session).toHaveBeenCalledWith(ADDRESS);
    });

    it("should link to Security after the settings every account has", () => {
      expect(screen.getAllByRole("link").map((item) => item.getAttribute("href"))).toEqual([
        "/account/wallets",
        "/account/notifications",
        "/account/credits",
        "/account/security",
        "/account/delete",
      ]);
    });

    it("should mark the open section", () => {
      expect(link("Wallets")?.getAttribute("aria-current")).toBe("page");
      expect(link("Security")?.getAttribute("aria-current")).toBeNull();
    });
  });

  describe("when this browser holds no Magic session", () => {
    beforeEach(() => {
      magic.session.mockReturnValue(false);
      show();
    });

    it("should offer neither Security nor Delete account", () => {
      expect(link("Security")).toBeNull();
      expect(link("Delete account")).toBeNull();
      expect(link("Credits Settings")).toBeTruthy();
    });
  });

  describe("when Credits Settings is switched off", () => {
    beforeEach(() => {
      magic.session.mockReturnValue(true);
      show(ADDRESS, false);
    });

    it("should leave it out of the menu and keep every other section", () => {
      expect(link("Credits Settings")).toBeNull();
      expect(screen.getAllByRole("link").map((item) => item.getAttribute("href"))).toEqual([
        "/account/wallets",
        "/account/notifications",
        "/account/security",
        "/account/delete",
      ]);
    });
  });

  describe("when the site has no Magic key", () => {
    beforeEach(() => {
      magic.key = "";
      magic.session.mockReturnValue(true);
      show();
    });

    it("should offer neither Security nor Delete account", () => {
      expect(link("Security")).toBeNull();
      expect(link("Delete account")).toBeNull();
    });
  });

  describe("when the chrome is still on another account", () => {
    beforeEach(() => {
      magic.session.mockReturnValue(true);
      show(OTHER);
    });

    it("should offer nothing that acts on the chrome's account", () => {
      expect(link("Security")).toBeNull();
      expect(link("Delete account")).toBeNull();
      expect(screen.queryByRole("button", { name: "Logout" })).toBeNull();
    });
  });
});
