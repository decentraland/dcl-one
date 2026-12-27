// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LAND_NETWORKS } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { relayedApproval } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { createDemo, demoIdentity, DemoShell, type DemoScenario } from "./demo";
import SettingsPage from "./SettingsPage";

function renderSettings(s: Partial<DemoScenario> = {}, before?: (demo: ReturnType<typeof createDemo>) => void) {
  const demo = createDemo({
    session: "web3",
    handlers: { nfts: () => ({ data: [{ nft: { contractAddress: BOOK.collection, chainId: 137 } }] }), sales: () => ({ data: [], total: 0 }) },
    ...s,
  });
  before?.(demo);
  render(
    <DemoShell demo={demo} path="/shop/settings">
      <SettingsPage />
    </DemoShell>,
  );
  return demo;
}

const MARKET = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const LAND = LAND_NETWORKS[CHAIN.ETHEREUM]!;
const allow = (demo: ReturnType<typeof createDemo>, chain: number, spender: string, amount = 10n ** 30n) => demo.chain.allowances.set(`${chain}:${BOOK.buyer}:${spender.toLowerCase()}`, amount);
const approve = (demo: ReturnType<typeof createDemo>, chain: number, contract: string, operator: string) => demo.chain.approvals.set(`${chain}:${contract.toLowerCase()}:${BOOK.buyer}:${operator.toLowerCase()}`, true);

const rows = () => screen.getAllByTestId("authorization").map((row) => row.textContent ?? "");
const turnOff = (name: RegExp) => screen.findByRole("button", { name });
const press = async (button: HTMLElement) => act(async () => fireEvent.click(button));

describe("the settings page (authorizations)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete window.__DCL_PUBLIC__;
  });

  it("signed out: draws the Marketplace's Get Started sign-in page", () => {
    renderSettings({ session: "signedOut" });
    expect(screen.getByTestId("settings-signed-out")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Get Started" })).toBeTruthy();
  });

  it("never says the wallet now shown was copied when the copy was of the one before", async () => {
    const writes: { value: string; done: () => void }[] = [];
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: (value: string) => new Promise<void>((done) => writes.push({ value, done })) } }));
    const demo = createDemo({ session: "web3" });
    const page = (signer: string) => (
      <DemoShell demo={{ ...demo, host: { ...demo.host, identity: demoIdentity(signer) } }} path="/shop/settings">
        <SettingsPage />
      </DemoShell>
    );
    const { rerender } = render(page(BOOK.buyer));
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    rerender(page(BOOK.creator));
    expect(screen.getByTitle(BOOK.creator)).toBeInTheDocument();
    await act(async () => writes[0]!.done());
    expect(writes[0]!.value.toLowerCase()).toBe(BOOK.buyer.toLowerCase());
    expect(screen.getByRole("button", { name: "Copy address" })).toBeInTheDocument();
    expect(screen.queryByText("Address copied")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    await act(async () => writes[1]!.done());
    expect(writes[1]!.value.toLowerCase()).toBe(BOOK.creator.toLowerCase());
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(screen.getByText("Address copied")).toBeInTheDocument();
  });

  it("lists only what is on, with how much and for whom, and offers to turn nothing on", async () => {
    renderSettings({}, (demo) => {
      allow(demo, 137, MARKET);
      allow(demo, 1, requireContracts(CHAIN.ETHEREUM).bids!.address, 250n * 10n ** 18n);
      approve(demo, 137, BOOK.collection, MARKET);
    });
    await waitFor(() => expect(rows()).toHaveLength(3));
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    expect(rows()[0]).toMatch(/^Unlimited MANADecentraland Marketplace V3 on Polygon/i);
    expect(screen.getByText(/Turning one off on Polygon is usually free/)).toBeInTheDocument();
    expect(rows()[0]).not.toContain("fee");
    expect(rows()[1]).toMatch(/^Up to 250 MANADecentraland Offers on Ethereum/);
    expect(rows()[1]).toContain("has an Ethereum network fee");
    expect(rows()[2]).toMatch(/^All your items in .*Decentraland Marketplace V3 on Polygon/i);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Turn off/ })).toHaveLength(3);
  });

  it("lists the permissions to rent, to rent out and to buy a NAME", async () => {
    renderSettings({}, (demo) => {
      allow(demo, 1, LAND.rentals);
      allow(demo, 1, LAND.nameController, 100n * 10n ** 18n);
      approve(demo, 1, LAND.land, LAND.rentals);
      approve(demo, 1, LAND.estate, LAND.rentals);
    });
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows().join("\n")).toMatch(/Unlimited MANADecentraland Rentals[^]*Up to 100 MANADecentraland NAMEs[^]*All your LANDDecentraland Rentals[^]*All your EstatesDecentraland Rentals/);
    expect(rows()[2]).toContain("can't be rented until it's on again. The exception is anything you haven't claimed back from a rental that ended.");
  });

  it("lists every contract that may spend the account's MANA, on both networks", async () => {
    const [polygon, ethereum] = [requireContracts(CHAIN.POLYGON), requireContracts(CHAIN.ETHEREUM)];
    const spenders = [
      ...[polygon.collectionStore!, polygon.creditsManager!, polygon.legacyMarketplace!, polygon.bids!, ...polygon.offChainMarketplaces].map(({ address }) => [137, address] as const),
      ...[ethereum.legacyMarketplace!, ethereum.bids!, ethereum.rentals!, ...ethereum.offChainMarketplaces].map(({ address }) => [1, address] as const),
      [1, LAND.nameController] as const,
    ];
    expect(spenders).toHaveLength(14);
    renderSettings({}, (demo) => spenders.forEach(([chain, spender]) => allow(demo, chain, spender)));
    await waitFor(() => expect(rows()).toHaveLength(spenders.length));
    const linked = screen.getAllByTestId("authorization").map((row) => {
      const { host, pathname } = new URL(within(row).getByRole<HTMLAnchorElement>("link").href);
      return `${host.includes("polygon") ? 137 : 1}:${pathname.split("/").pop()!.toLowerCase()}`;
    });
    expect(linked.sort()).toEqual(spenders.map(([chain, spender]) => `${chain}:${spender.toLowerCase()}`).sort());
  });

  it("lists the original Marketplace's permission over a collection, LAND, Estates and NAMEs, and says what each moves", async () => {
    const [polygon, ethereum] = [CHAIN.POLYGON, CHAIN.ETHEREUM].map((chain) => requireContracts(chain).legacyMarketplace!.address);
    const property = [LAND.land, LAND.estate, LAND.nameRegistrar];
    const demo = renderSettings(
      { handlers: { nfts: () => ({ data: [{ nft: { contractAddress: BOOK.collection, chainId: 137 } }, ...property.map((contractAddress) => ({ nft: { contractAddress, chainId: 1 } }))] }), sales: () => ({ data: [], total: 0 }) } },
      (d) => {
        approve(d, 137, BOOK.collection, polygon!);
        for (const contract of property) approve(d, 1, contract, ethereum!);
      },
    );
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows().every((row) => /Original Decentraland Marketplace/.test(row))).toBe(true);
    expect(rows()[0]).toContain("Moves an item of yours in this collection when a listing on the original Marketplace sells it.");
    expect(rows()[1]).toMatch(/^All your LAND.*Moves your LAND when a listing on the original Marketplace sells it\..*your LAND on sale there can't be bought, but its listings aren't removed\./);
    expect(rows()[2]).toMatch(/^All your Estates.*Moves your Estates when .* sells them\..*but their listings aren't removed\./);
    expect(rows()[3]).toMatch(/^All your NAMEs/);
    await press(await turnOff(/^Turn off All your items in .*Original Decentraland Marketplace on Polygon/));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1));
  });

  it("turns one off through the relay, says so, and leaves the focus on the page", async () => {
    const demo = renderSettings({}, (d) => allow(d, 137, MARKET));
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByText(/^Turned off: Unlimited MANA, Decentraland Marketplace V3 on Polygon\.$/i)).toBeInTheDocument();
    expect(await screen.findByText("Nothing is on for your MANA or the items you have.")).toBeInTheDocument();
    expect(demo.relay.posts.map(relayedApproval)).toEqual([{ owner: BOOK.buyer.toLowerCase(), spender: MARKET, amount: 0n }]);
    expect(document.activeElement).toHaveTextContent(/^These are the permissions you gave/);
  });

  it("says to confirm it in the wallet while that is open, and that it is still on when declined", async () => {
    let decline = () => {};
    const demo = renderSettings({}, (d) => {
      allow(d, 137, MARKET);
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      provider.request = (asked) =>
        asked.method === "eth_signTypedData_v4" ? new Promise((_, reject) => (decline = () => reject(Object.assign(new Error("User rejected the request."), { code: 4001 })))) : request(asked);
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByText("Confirm it in your wallet")).toHaveAttribute("role", "status");
    expect(await turnOff(/Marketplace V3 on Polygon/i)).toBeDisabled();
    await waitFor(() => expect(demo.relay.posts).toHaveLength(0));
    await act(async () => decline());
    expect(await screen.findByRole("alert")).toHaveTextContent("You declined it in your wallet. It's still on.");
    expect(screen.queryByText(/^Turned off/)).toBeNull();
    expect(await turnOff(/Marketplace V3 on Polygon/i)).toBeEnabled();
  });

  it("doesn't say it was declined, nor that it is still on, when the wallet fails otherwise", async () => {
    renderSettings({}, (d) => {
      allow(d, 137, MARKET);
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      // Neither the relay's signature nor the wallet's own transaction, which it tries next.
      provider.request = (asked) => (["eth_signTypedData_v4", "eth_sendTransaction"].includes(asked.method) ? Promise.reject(new Error("The wallet could not sign")) : request(asked));
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That didn't go through. Try again.");
    expect(alert).not.toHaveTextContent(/declined|still on/);
    expect(screen.queryByText(/^Turned off/)).toBeNull();
  });

  it("an Ethereum one needs the wallet on Ethereum: it asks to switch, never switches by itself", async () => {
    const demo = renderSettings({}, (d) => allow(d, 1, requireContracts(CHAIN.ETHEREUM).bids!.address));
    await press(await turnOff(/Decentraland Offers on Ethereum/));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Switch your wallet to Ethereum");
    expect(demo.wallet.chainId).toBe(137);
    await press(within(alert).getByRole("button", { name: "Switch to Ethereum" }));
    expect(demo.wallet.chainId).toBe(1);
  });

  it("can turn off an allowance to the build's credits manager after the runtime one replaces it", async () => {
    const built = `0x${"23".repeat(20)}`;
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
    vi.stubEnv("VITE_SHOP_CREDITS_MANAGER", built);
    window.__DCL_PUBLIC__ = { shopChainId: "137", shopCreditsManager: `0x${"45".repeat(20)}` };
    const demo = renderSettings({}, (d) => allow(d, 137, built, 10n ** 18n));
    await press(await turnOff(/^Turn off Up to 1 MANA, Decentraland Credits on Polygon/));
    await waitFor(() => expect(demo.relay.posts.map(relayedApproval)).toEqual([{ owner: BOOK.buyer.toLowerCase(), spender: built, amount: 0n }]));
  });

  it("says when one can't be read, never that it is off, and reads it again when asked", async () => {
    let down = true;
    renderSettings({}, (demo) => {
      allow(demo, 137, MARKET);
      const reader = demo.services.reader!;
      const call = reader.call.bind(reader);
      reader.call = async (...args) => {
        if (down && JSON.stringify(args).includes(MARKET.slice(2))) throw new Error("down");
        return call(...args);
      };
    });
    expect(await screen.findByText(/We couldn't check all your permissions/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    expect(screen.queryByText("Nothing is on for your MANA or the items you have.")).toBeNull();
    down = false;
    await press(screen.getByRole("button", { name: "Try again" }));
    expect(await turnOff(/Marketplace V3 on Polygon/i)).toBeEnabled();
    expect(screen.queryByText(/We couldn't check/)).toBeNull();
  });
});
