// @vitest-environment jsdom
import "../test-setup";
import { act, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { primeRemoteFlags, remoteFlagState, REMOTE_FLAG } from "@dcl/one-ui/apps/shop/remote-flags";
import { evmAddress } from "@shop/model/address";
import { SIGNED_OUT, type Session } from "@shop/model/settlement";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import type { MarketplaceAudience } from "@shop/market/access-rule";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { fixtureHost, type SessionKind } from "../discovery/fixtures";
import { MarketplaceGate } from "./MarketplaceGate";
import { marketplaceAccess, marketplaceSession } from "@shop/market/access-rule";
import { marketplaceOn } from "./testing-flags";

const ME = evmAddress("0x0000000000000000000000000000000000000b0b");
const web3: Session = { kind: "web3", wallet: ME };
const web2: Session = { kind: "web2", account: ME };

afterEach(() => primeRemoteFlags(null));

describe("who sees the Marketplace", () => {
  it("a web3 session, with the rollout on, on a node that offers resales: no one else", () => {
    expect(marketplaceAccess(true, { session: web3, resolving: false }, true, "web3")).toBe("on");
    expect(marketplaceAccess(true, { session: web2, resolving: false }, true, "web3")).toBe("off");
    expect(marketplaceAccess(true, { session: SIGNED_OUT, resolving: false }, true, "web3")).toBe("off");
    expect(marketplaceAccess(false, { session: web3, resolving: false }, true, "web3")).toBe("off");
    expect(marketplaceAccess(true, { session: web3, resolving: false }, false, "web3")).toBe("off");
  });

  it("counts a web3 kind the host only guessed (a sign-in it never recorded) as web2", () => {
    expect(marketplaceSession(web3, false)).toEqual({ kind: "web2", account: ME });
    expect(marketplaceSession(web3, true)).toBe(web3);
    expect(marketplaceSession(web2, false)).toBe(web2);
    expect(marketplaceAccess(true, { session: marketplaceSession(web3, false), resolving: false }, true, "web3")).toBe("off");
  });

  it("waits while the flag has not answered or the session is being read back, never deciding early", () => {
    expect(marketplaceAccess(null, { session: web3, resolving: false }, true, "web3")).toBe("pending");
    expect(marketplaceAccess(true, { session: SIGNED_OUT, resolving: true }, true, "web3")).toBe("pending");
    expect(marketplaceAccess(null, { session: SIGNED_OUT, resolving: false }, true, "web3")).toBe("off");
    expect(marketplaceAccess(null, { session: web2, resolving: false }, true, "web3")).toBe("off");
    expect(marketplaceAccess(null, { session: SIGNED_OUT, resolving: true }, true, "web3")).toBe("pending");
    // An answer that is already "off" needs no session at all.
    expect(marketplaceAccess(false, { session: SIGNED_OUT, resolving: true }, true, "web3")).toBe("off");
  });

  it("reads the flag as unanswered until the file answers, then as it says", () => {
    primeRemoteFlags(null);
    expect(remoteFlagState(REMOTE_FLAG.marketplaceFeatures)).toBeNull();
    primeRemoteFlags({});
    expect(remoteFlagState(REMOTE_FLAG.marketplaceFeatures)).toBe(false);
    primeRemoteFlags({ "dapps-shop-marketplace-features": true });
    expect(remoteFlagState(REMOTE_FLAG.marketplaceFeatures)).toBe(true);
  });
});

describe("a web3-only Marketplace page (selling)", () => {
  // An unprimed flag is read from the service: this one never answers, so the gate stays pending.
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {}))));
  afterEach(() => vi.unstubAllGlobals());

  function page(session: SessionKind, flags: Record<string, boolean> | null) {
    primeRemoteFlags(flags);
    const router = createMemoryRouter(
      [
        { path: "/shop/token/x/1/sell", element: <MarketplaceGate audience="web3"><p>SELL PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/token/x/1/sell"] },
    );
    const view = render(
      <ShopWalletProvider host={fixtureHost(session)}>
        <RouterProvider router={router} />
      </ShopWalletProvider>,
    );
    return { router, unmount: view.unmount };
  }

  it("is drawn for a web3 session with the rollout on", () => {
    page("web3", { "dapps-shop-marketplace-features": true });
    expect(screen.getByText("SELL PAGE")).toBeInTheDocument();
  });

  it("sends a web3 session whose sign-in the host only guessed to the overview", () => {
    primeRemoteFlags({ "dapps-shop-marketplace-features": true });
    const router = createMemoryRouter(
      [
        { path: "/shop/token/x/1/sell", element: <MarketplaceGate audience="web3"><p>SELL PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/token/x/1/sell"] },
    );
    render(
      <ShopWalletProvider host={{ ...fixtureHost("web3"), web3Usable: false }}>
        <RouterProvider router={router} />
      </ShopWalletProvider>,
    );
    expect(router.state.location.pathname).toBe("/shop/overview");
  });

  it("follows a host's declared switch over the file's answer, either way", () => {
    onTestFinished(marketplaceOn(false));
    const off = page("web3", { "dapps-shop-marketplace-features": true });
    expect(off.router.state.location.pathname).toBe("/shop/overview");
    off.router.dispose();
    off.unmount();
    onTestFinished(marketplaceOn(true));
    page("web3", {});
    expect(screen.getByText("SELL PAGE")).toBeInTheDocument();
  });

  it("sends a web2 or signed-out visitor, or anyone while the rollout is off, to the overview", () => {
    for (const [session, flags] of [
      ["web2", { "dapps-shop-marketplace-features": true }],
      ["signedOut", { "dapps-shop-marketplace-features": true }],
      ["web3", {}],
    ] as const) {
      const { router, unmount } = page(session, flags);
      expect(router.state.location.pathname).toBe("/shop/overview");
      expect(screen.queryByText("SELL PAGE")).toBeNull();
      router.dispose();
      unmount();
    }
  });

  it("a flags read that gives up counts as off: the page goes to the overview instead of staying blank", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("flags down"))));
    const { router } = page("web3", null);
    await waitFor(() => expect(router.state.location.pathname).toBe("/shop/overview"));
    expect(screen.queryByText("SELL PAGE")).toBeNull();
  });

  it("draws nothing while the flag has not answered, rather than sending a web3 visitor away", () => {
    const { router } = page("web3", null);
    expect(router.state.location.pathname).toBe("/shop/token/x/1/sell");
    expect(screen.queryByText("SELL PAGE")).toBeNull();
    expect(screen.queryByText("OVERVIEW")).toBeNull();
  });
});

describe("a page an email account may open while it can send on Ethereum", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {}))));
  afterEach(() => {
    vi.unstubAllGlobals();
    setThirdwebSession(null);
  });

  function page(flags: Record<string, boolean> | null) {
    primeRemoteFlags(flags);
    const router = createMemoryRouter(
      [
        { path: "/shop/page", element: <MarketplaceGate audience="web3" ethereumByEmail><p>PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/page"] },
    );
    const host = fixtureHost("web2");
    setThirdwebSession({ token: "example-session-1", address: host.identity!.signer });
    const view = render(<ShopWalletProvider host={host}><RouterProvider router={router} /></ShopWalletProvider>);
    onTestFinished(() => {
      view.unmount();
      router.dispose();
    });
    return () => router.state.location.pathname;
  }
  const ON = { "dapps-shop-marketplace-features": true, "dapps-shop-ethereum-by-email": true };

  it("draws it, and keeps it once a switch goes off", () => {
    const at = page(ON);
    expect(screen.getByText("PAGE")).toBeInTheDocument();
    act(() => primeRemoteFlags({ ...ON, "dapps-shop-ethereum-by-email": false }));
    expect(screen.getByText("PAGE")).toBeInTheDocument();
    expect(at()).toBe("/shop/page");
  });

  it.each(Object.keys(ON))("sends it to the overview with %s off", (flag) => {
    expect(page({ ...ON, [flag]: false })()).toBe("/shop/overview");
  });

  it("waits while the switches haven't answered", () => {
    expect(page(null)()).toBe("/shop/page");
    expect(screen.queryByText("PAGE")).toBeNull();
    // Nor while the host declares the Marketplace's own, and only this one is unread.
    onTestFinished(marketplaceOn(true));
    expect(page(null)()).toBe("/shop/page");
  });
});

describe("a page an email account may open to sign in again, while its signer isn't here (managing a LAND)", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {}))));
  afterEach(() => vi.unstubAllGlobals());

  const ON = { "dapps-shop-marketplace-features": true, "dapps-shop-ethereum-by-email": true };
  it.each([
    ["draws it", true, ON, "/shop/page"],
    ["sends it to the overview where the page doesn't ask for that", false, ON, "/shop/overview"],
    ["sends it to the overview with the Ethereum switch off", true, { ...ON, "dapps-shop-ethereum-by-email": false }, "/shop/overview"],
    ["sends it to the overview with the Marketplace off", true, { ...ON, "dapps-shop-marketplace-features": false }, "/shop/overview"],
  ])("%s", (_, signsInAgain, flags, at) => {
    primeRemoteFlags(flags);
    const router = createMemoryRouter(
      [
        { path: "/shop/page", element: <MarketplaceGate audience="web3" ethereumByEmail signsInAgain={signsInAgain}><p>PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/page"] },
    );
    const view = render(<ShopWalletProvider host={{ ...fixtureHost("web2"), provider: null, signerAway: () => "managed" }}><RouterProvider router={router} /></ShopWalletProvider>);
    onTestFinished(() => {
      view.unmount();
      router.dispose();
    });
    expect(router.state.location.pathname).toBe(at);
  });
});

describe("a page a signed-out visitor opens too (renting a LAND)", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {}))));
  afterEach(() => vi.unstubAllGlobals());

  function page(session: SessionKind, marketplace: boolean | null = true) {
    primeRemoteFlags(marketplace === null ? null : { "dapps-shop-marketplace-features": marketplace, "dapps-shop-ethereum-by-email": false });
    const router = createMemoryRouter(
      [
        { path: "/shop/page", element: <MarketplaceGate audience="web3" ethereumByEmail signedOut><p>PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/page"] },
    );
    const view = render(<ShopWalletProvider host={fixtureHost(session)}><RouterProvider router={router} /></ShopWalletProvider>);
    onTestFinished(() => {
      view.unmount();
      router.dispose();
    });
    return () => router.state.location.pathname;
  }

  it("draws it for a signed-out visitor, whom the page asks to sign in before anything is sent", () => {
    expect(page("signedOut")()).toBe("/shop/page");
    expect(screen.getByText("PAGE")).toBeInTheDocument();
  });

  it("sends a signed-out visitor to the overview while the Marketplace is off", () => {
    expect(page("signedOut", false)()).toBe("/shop/overview");
    expect(screen.queryByText("PAGE")).toBeNull();
  });

  it("draws nothing for a signed-out visitor while the switch isn't known", () => {
    expect(page("signedOut", null)()).toBe("/shop/page");
    expect(screen.queryByText("PAGE")).toBeNull();
  });

  it("still sends an email account that can't send on Ethereum to the overview", () => {
    expect(page("web2")()).toBe("/shop/overview");
    expect(screen.queryByText("PAGE")).toBeNull();
  });
});

describe("a Marketplace page for each audience", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {}))));
  afterEach(() => vi.unstubAllGlobals());

  function gated(audience: MarketplaceAudience, session: SessionKind, manaHeld: boolean | null = null, drawn?: { page: boolean }) {
    primeRemoteFlags({ "dapps-shop-marketplace-features": true });
    const router = createMemoryRouter(
      [
        { path: "/shop/page", element: <MarketplaceGate audience={audience}><p>PAGE</p></MarketplaceGate> },
        { path: "/shop/overview", element: <p>OVERVIEW</p> },
      ],
      { initialEntries: ["/shop/page"] },
    );
    const view = render(
      <ShopWalletProvider host={fixtureHost(session)}>
        <ShopManaHeldContext.Provider value={manaHeld}>
          <RouterProvider router={router} />
        </ShopManaHeldContext.Provider>
      </ShopWalletProvider>,
    );
    const shown = router.state.location.pathname === "/shop/page";
    if (drawn) drawn.page = !!view.queryByText("PAGE");
    router.dispose();
    view.unmount();
    return shown;
  }

  it("`everyone` (rankings, accounts, shared lists, LAND's page, transfers) draws for any visitor, signed out included", () => {
    expect(["web3", "web2", "signedOut"].map((s) => gated("everyone", s as SessionKind))).toEqual([true, true, true]);
  });

  it("`mana` (offers) draws for web3, and for a web2 account only once its MANA is known to be there", () => {
    expect(gated("mana", "web3")).toBe(true);
    expect(gated("mana", "web2", true)).toBe(true);
    expect(gated("mana", "web2", false)).toBe(false);
    expect(gated("mana", "signedOut", true)).toBe(false);
  });

  it("`mana` keeps a web2 account on the page while its MANA is still being read, never sending a holder away", () => {
    const drawn = { page: true };
    expect(gated("mana", "web2", null, drawn)).toBe(true);
    // Pending: the page waits, drawn neither as the page nor as a redirect.
    expect(drawn.page).toBe(false);
  });

  it("`web3` (selling, accepting offers, LAND rentals) draws for web3 only, whatever a web2 account holds", () => {
    expect(gated("web3", "web3")).toBe(true);
    expect(gated("web3", "web2", true)).toBe(false);
  });
});
