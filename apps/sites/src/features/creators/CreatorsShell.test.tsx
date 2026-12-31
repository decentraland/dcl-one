// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SitesLocaleContext, type SitesLocale } from "@dcl/one-ui";

import { useTranslation } from "@/data/lib/creators/intl";
import es from "@/data/lib/creators/intl/es.json";

import { generatePrivateKey } from "viem/accounts";

import { createIdentityFromPrivateKey } from "@/data/lib/auth/identity";
import { clearIdentity, setIdentity } from "@/data/lib/auth/session";

import CreatorsShell, { type CreatorsPage } from "./CreatorsShell";
import { resetLoginReportForTests } from "./loginReport";
import { useWallet } from "./store/wallet";

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  }),
);

vi.mock("./hooks/useFeatureFlag", () => ({ useFeatureFlag: () => ({ enabled: false, isLoading: false }) }));
vi.mock("./hooks/useFailureReports", () => ({ useFailureReports: () => {} }));
const helpChat = vi.hoisted(() => vi.fn());
vi.mock("./hooks/useHelpChat", () => ({ useHelpChat: helpChat }));
vi.mock("./components/SubNav", () => ({ SubNav: () => <nav aria-label="Creators sections" /> }));
vi.mock("./components/Toasts", () => ({ Toasts: () => null }));
vi.mock("./components/CollectionsPage", () => ({
  CollectionsPage: () => (
    <>
      <h1>Collections</h1>
      <p>{useTranslation().t("collections_page.new_collection")}</p>
    </>
  ),
}));
vi.mock("./components/ItemEditorPage", () => ({ ItemEditorPage: () => <h1>Item editor</h1> }));
vi.mock("@/data/lib/shop/marketplace-access", () => ({ useMarketplaceHere: () => false }));

const telemetry = vi.hoisted(() => ({ track: vi.fn(), userId: "" }));
vi.mock("@/core/lib/telemetry/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/lib/telemetry/track")>()),
  track: telemetry.track,
}));
vi.mock("@/core/lib/telemetry/page-view", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/lib/telemetry/page-view")>()),
  lookupSession: async () => ({ sid: "sid-example", userId: telemetry.userId }),
}));

const env = vi.hoisted(() => ({ nodeEnvUnknown: false }));
vi.mock("@/data/lib/creators/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/lib/creators/config")>()),
  get nodeEnvUnknown() {
    return env.nodeEnvUnknown;
  },
}));

function renderShell(page: CreatorsPage, locale: SitesLocale = "en") {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/create/collections"]}>
        <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>
          <CreatorsShell page={page} sid="s1" />
        </SitesLocaleContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  env.nodeEnvUnknown = false;
});

afterEach(() => {
  cleanup();
  helpChat.mockClear();
  telemetry.track.mockClear();
  telemetry.userId = "";
  resetLoginReportForTests();
  clearIdentity();
  useWallet.setState({ session: null, restored: false });
});

describe("when a creators page opens for a signed-in account", () => {
  let address: string;

  beforeEach(async () => {
    const identity = await createIdentityFromPrivateKey(generatePrivateKey());
    setIdentity(identity);
    address = identity.signer.toLowerCase();
    telemetry.userId = address;
    renderShell("collections");
    await screen.findByRole("heading", { name: "Collections" });
  });

  it("should send the account's Login as a session that was already there", async () => {
    await waitFor(() =>
      expect(telemetry.track).toHaveBeenCalledWith("Login", { restoreSession: true }, { sid: "sid-example", userId: address }),
    );
  });
});

describe("when a creators page opens for a visitor", () => {
  beforeEach(async () => {
    renderShell("collections");
    await screen.findByRole("heading", { name: "Collections" });
  });

  it("should send no Login", async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(telemetry.track).not.toHaveBeenCalledWith("Login", expect.anything(), expect.anything());
  });
});

describe("when a creators page with the site chrome opens", () => {
  beforeEach(async () => {
    renderShell("collections");
    await screen.findByRole("heading", { name: "Collections" });
  });

  it("should show the Sites top bar", () => {
    const banner = within(screen.getByRole("banner", { name: "Decentraland" }));
    expect(banner.getByRole("button", { name: "Open menu" })).toBeTruthy();
    expect(banner.queryByRole("button", { name: "Toggle navigation menu" })).toBeNull();
  });

  it("should select the page's Create destination in the top bar", () => {
    const current = screen.getByRole("banner").querySelectorAll('a[aria-current="page"]');
    expect([...current].map((link) => link.getAttribute("href"))).toEqual(["/create/collections"]);
  });

  it("should keep the section's field behind the chrome", () => {
    expect(document.querySelector("[data-site-layout] [data-creators]")).toBeTruthy();
  });

  it("should show the site footer", () => {
    expect(screen.getByRole("contentinfo")).toBeTruthy();
  });

  it("should offer the help chat at its usual height", () => {
    expect(helpChat).toHaveBeenLastCalledWith(false);
  });
});

describe("when the site is in another language", () => {
  it("should show the page in that language", async () => {
    renderShell("collections", "es");
    expect(await screen.findByText(es.collections_page.new_collection)).toBeTruthy();
  });
});

describe("when the node has not told which network it works on", () => {
  beforeEach(async () => {
    env.nodeEnvUnknown = true;
    renderShell("collections");
    await screen.findByTestId("maintenance-page");
  });

  it("should not open the page that would sign for a chain nobody knows", () => {
    expect(screen.queryByRole("heading", { name: "Collections" })).toBeNull();
  });
});

describe("when the full-screen item editor opens", () => {
  beforeEach(async () => {
    renderShell("editor");
    await screen.findByRole("heading", { name: "Item editor" });
  });

  it("should render without the site chrome", () => {
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("contentinfo")).toBeNull();
    expect(document.querySelector("[data-site-layout]")).toBeNull();
  });

  it("should lift the help chat above the editor's footer", () => {
    expect(helpChat).toHaveBeenLastCalledWith(true);
  });
});
