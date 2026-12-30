// @vitest-environment jsdom
import "../test-setup";
import { focusManager, onlineManager, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { LAND_NETWORKS } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { orderMarketplaces } from "@shop/market/lib/contracts";
import { ContractName, getContract } from "@/data/lib/creators/chain/contracts";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { keepSentPermission, sentPermission } from "@/data/lib/shop/checkout/permissionSends";
import { relayedApproval } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { accountWallet } from "../market/lib/accountWallet";
import { readyToPay } from "../market/components/payFee.testing";
import { createDemo, demoIdentity, DemoShell, type DemoScenario } from "./demo";
import SettingsPage from "./SettingsPage";
import { fakeChain } from "../market/testing";

function renderSettings(s: Partial<DemoScenario> = {}, before?: (demo: ReturnType<typeof createDemo>) => void, first?: ReactNode) {
  const demo = createDemo({
    session: "web3",
    handlers: { nfts: () => ({ data: [{ nft: { contractAddress: BOOK.collection, chainId: 137 } }] }), sales: () => ({ data: [], total: 0 }) },
    ...s,
  });
  before?.(demo);
  render(
    <DemoShell demo={demo} path="/shop/settings">
      {first}
      <SettingsPage />
    </DemoShell>,
  );
  return demo;
}

/** The demo's queries aren't read again when the window gets the focus; the site's are, unless they say otherwise. */
function FocusRefetches() {
  const client = useQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, refetchOnWindowFocus: true } });
  return null;
}

const MARKET = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const LAND = LAND_NETWORKS[CHAIN.ETHEREUM]!;
const allow = (demo: ReturnType<typeof createDemo>, chain: number, spender: string, amount = 10n ** 30n) => demo.chain.allowances.set(`${chain}:${BOOK.buyer}:${spender.toLowerCase()}`, amount);
const approve = (demo: ReturnType<typeof createDemo>, chain: number, contract: string, operator: string) => demo.chain.approvals.set(`${chain}:${contract.toLowerCase()}:${BOOK.buyer}:${operator.toLowerCase()}`, true);

const rows = () => screen.getAllByTestId("authorization").map((row) => row.textContent ?? "");
const turnOff = (name: RegExp) => screen.findByRole("button", { name });
const press = async (button: HTMLElement) => act(async () => fireEvent.click(button));

// What turning one off from the wallet costs is read from the Shop's own node, which the demo isn't.
let restoreChain: () => void;
beforeEach(() => void (restoreChain = fakeChain({ fee: {} })));
afterEach(() => restoreChain());

describe("the settings page (authorizations)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    localStorage.clear();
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
    expect(rows()[0]).toMatch(/^Unlimited MANAAlso pays for your offers when someone accepts themDecentraland Marketplace V3 on Polygon/i);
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
    expect(rows().join("\n")).toMatch(/Up to 100 MANADecentraland NAMEs[^]*Unlimited MANADecentraland Rentals[^]*All your LANDDecentraland Rentals[^]*All your EstatesDecentraland Rentals/);
    expect(rows()[2]).toContain("can't be rented until it's on again. The exception is anything you haven't claimed back from a rental that ended.");
  });

  it("groups them by what the account does, each once, with its network's MANA mark", async () => {
    renderSettings({}, (demo) => {
      for (const { address } of [requireContracts(CHAIN.POLYGON).collectionStore!, getContract(ContractName.CollectionManager, 137), { address: MARKET }]) allow(demo, 137, address);
      allow(demo, 1, requireContracts(CHAIN.ETHEREUM).bids!.address, 250n * 10n ** 18n);
      allow(demo, 1, LAND.rentals);
      approve(demo, 137, BOOK.collection, MARKET);
      approve(demo, 1, LAND.land, LAND.rentals);
    });
    await waitFor(() => expect(rows()).toHaveLength(7));
    const groups = screen.getAllByRole("region").map((group) => {
      const inside = within(group).getAllByTestId("authorization");
      return [within(group).getByRole("heading", { level: 2 }).textContent, ...inside.map((row) => `${within(row).getByRole("heading", { level: 3 }).textContent} ${row.querySelector("h3 [data-network]")?.getAttribute("data-network") ?? "-"}`)];
    });
    expect(groups).toEqual([
      ["Buy", "Unlimited MANA polygon", "Unlimited MANA polygon"],
      ["Offers", "Up to 250 MANA ethereum"],
      ["Sell", expect.stringMatching(/^All your items in .* -$/)],
      ["Rent", "Unlimited MANA ethereum", "All your LAND -"],
      ["Publish", "Unlimited MANA polygon"],
    ]);
    expect(rows().filter((row) => row.includes("Also pays for your offers when someone accepts them"))).toEqual([expect.stringContaining("Decentraland Marketplace V3")]);
  });

  it("shows a collection with its first item's picture, and links to it", async () => {
    const item = { id: "one", contractAddress: BOOK.collection, itemId: "0", name: "Visor", thumbnail: "https://example.com/visor.png", rarity: "epic", category: "wearable", creator: BOOK.creator, chainId: 137, network: "MATIC" };
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => new Response(JSON.stringify({ data: String(url).includes("/catalog/items") ? [item] : [], total: 1 }), { headers: { "content-type": "application/json" } })));
    renderSettings({}, (demo) => approve(demo, 137, BOOK.collection, MARKET));
    const link = await screen.findByRole("link", { name: /^All your items in / });
    expect(new URL((link as HTMLAnchorElement).href).pathname).toBe(`/shop/collection/${BOOK.collection.toLowerCase()}`);
    await waitFor(() => expect(link.querySelector("img")?.src).toContain("visor.png"));
    expect(link.querySelector("[data-rarity=epic]")).not.toBeNull();
  });

  it("lists every contract that may spend the account's MANA, on both networks", async () => {
    const [polygon, ethereum] = [requireContracts(CHAIN.POLYGON), requireContracts(CHAIN.ETHEREUM)];
    const spenders = [
      ...[polygon.collectionStore!, polygon.creditsManager!, polygon.bids!, ...polygon.offChainMarketplaces].map(({ address }) => [137, address] as const),
      ...[ethereum.legacyMarketplace!, ethereum.bids!, ethereum.rentals!, ...ethereum.offChainMarketplaces].map(({ address }) => [1, address] as const),
      ...orderMarketplaces(137).map((address) => [137, address] as const),
      [137, getContract(ContractName.CollectionManager, 137).address] as const,
      [137, getContract(ContractName.ThirdPartyRegistry, 137).address] as const,
      [1, LAND.nameController] as const,
    ];
    expect(spenders).toHaveLength(17);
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

  it.each([
    ["web3", 3],
    ["web2", 0],
  ] as const)("lists the permissions over LAND, Estates and NAMEs of an account that holds none now, and offers only a wallet to turn them off (%s)", async (session, buttons) => {
    const marketplace = requireContracts(CHAIN.ETHEREUM).offChainMarketplaces[0]!.address;
    renderSettings({ session, handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => ({ data: [], total: 0 }) } }, (demo) => {
      for (const contract of [LAND.land, LAND.estate, LAND.nameRegistrar]) approve(demo, 1, contract, marketplace);
    });
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["All your LAND", "All your Estates", "All your NAMEs"]);
    expect(screen.queryAllByRole("button", { name: /^Turn off/ })).toHaveLength(buttons);
    for (const row of rows()) {
      expect(row.includes("An email account can't turn this off here.")).toBe(buttons === 0);
      expect(row.includes("If you turn it off")).toBe(buttons > 0);
    }
  });

  it("turns one off through the relay, says so, and leaves the focus on the page", async () => {
    const demo = renderSettings({}, (d) => allow(d, 137, MARKET));
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByText(/^Turned off: Unlimited MANA, Decentraland Marketplace V3 on Polygon\.$/i)).toBeInTheDocument();
    expect(await screen.findByText("Nothing is on for your MANA or the items you have.")).toBeInTheDocument();
    expect(demo.relay.posts.map(relayedApproval)).toEqual([{ owner: BOOK.buyer.toLowerCase(), spender: MARKET, amount: 0n }]);
    expect(document.activeElement).toHaveTextContent(/^You gave these permissions when you bought, sold, rented or made an offer\. If you turn one off, the Shop asks you again the next time it needs it\./);
    // It explains and never changes: read with the page, not announced.
    expect(within(document.activeElement as HTMLElement).getByRole("note")).toBeInTheDocument();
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
    expect(await turnOff(/Marketplace V3 on Polygon/i)).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(demo.relay.posts).toHaveLength(0));
    await act(async () => decline());
    expect(await screen.findByRole("alert")).toHaveTextContent("You declined it in your wallet. It's still on.");
    expect(screen.queryByText(/^Turned off/)).toBeNull();
    expect(await turnOff(/Marketplace V3 on Polygon/i)).not.toHaveAttribute("aria-disabled");
  });

  it.each([
    ["had no ETH for it, so nothing went out", "insufficient funds for gas", "You don't have enough ETH for the network fee."],
    ["failed in a way that doesn't tell whether it went out", "Internal error", "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check."],
  ])("doesn't say it was declined, nor that it is still on, when the wallet %s", async (_, message, said) => {
    renderSettings({ walletChainId: 1 }, (d) => {
      allow(d, 1, requireContracts(CHAIN.ETHEREUM).bids!.address);
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      provider.request = (asked) => (asked.method === "eth_sendTransaction" ? Promise.reject(new Error(message)) : request(asked));
    });
    await press(await turnOff(/Decentraland Offers on Ethereum/));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(said);
    expect(screen.queryByText(/^Turned off/)).toBeNull();
  });

  it("when the wallet can't pay the network fee, names the coin of its network", async () => {
    const asked: string[] = [];
    renderSettings({ relay: "refuse" }, (d) => {
      allow(d, 137, MARKET);
      d.relay.state.refuseBody = { error: "high_congestion" };
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      provider.request = (call) => (asked.push(call.method), call.method === "eth_sendTransaction" ? Promise.reject(new Error("insufficient funds for gas * price + value")) : request(call));
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    const pay = await readyToPay();
    expect(asked).not.toContain("eth_sendTransaction");
    await press(pay);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("You don't have enough POL for the network fee."));
    expect(asked.filter((method) => method === "eth_sendTransaction")).toHaveLength(1);
  });

  it("tells apart the two permissions to pay for a publication, and which one each publication asks for", async () => {
    renderSettings({}, (demo) => [ContractName.CollectionManager, ContractName.ThirdPartyRegistry].forEach((name) => allow(demo, 137, getContract(name, 137).address)));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(within(screen.getByRole("region", { name: "Publish" })).getAllByTestId("authorization")).toHaveLength(2);
    expect(rows()[0]).toMatch(/Decentraland Collection Manager.*your next publication asks for it again\./);
    expect(rows()[1]).toMatch(/Decentraland Third Party Registry.*Pays the fee when you publish linked items\.If you turn it off, your next publication of linked items asks for it again\./);
  });

  it("never says that the Shop could buy again what was listed on the first version of the original Marketplace", async () => {
    renderSettings({}, (demo) => allow(demo, 137, orderMarketplaces(137)[1]!));
    await turnOff(/first version/);
    expect(rows()[0]).toContain("Paid for listings made on the first version of the original Marketplace.If you turn it off, nothing changes in the Shop: it doesn't sell those listings any more.");
  });

  it.each([
    ["with their address when they read the same", 10n ** 18n, ["Decentraland Credits (0x4545…4545)", "Decentraland Credits (0x2323…2323)"]],
    ["by name alone when their limits differ", 2n * 10n ** 18n, ["Decentraland Credits", "Decentraland Credits"]],
  ])("names two Credits contracts %s", async (_, amount, holders) => {
    const [built, current] = [`0x${"23".repeat(20)}`, `0x${"45".repeat(20)}`];
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
    vi.stubEnv("VITE_SHOP_CREDITS_MANAGER", built);
    window.__DCL_PUBLIC__ = { shopChainId: "137", shopCreditsManager: current };
    renderSettings({}, (d) => (allow(d, 137, current, 10n ** 18n), allow(d, 137, built, amount)));
    const buttons = await waitFor(() => {
      const found = screen.getAllByRole("button", { name: /^Turn off .*Decentraland Credits/ });
      expect(found).toHaveLength(2);
      return found;
    });
    const named = buttons.map((button) => /, (.*) on Polygon$/.exec(button.getAttribute("aria-label")!)![1]);
    expect(named).toEqual(holders);
    expect(rows().map((row) => /MANA(Decentraland Credits.*?) on Polygon/.exec(row)![1])).toEqual(holders);
    expect(new Set(buttons.map((button) => button.getAttribute("aria-label"))).size).toBe(2);
  });

  it("keeps the focus on the button while it turns off, busy and deaf to a second press", async () => {
    const demo = renderSettings({ walletChainId: 1 }, (d) => allow(d, 1, requireContracts(CHAIN.ETHEREUM).bids!.address));
    const button = await turnOff(/Decentraland Offers on Ethereum/);
    button.focus();
    demo.wallet.next = "hold";
    await press(button);
    await screen.findByText("Confirm it in your wallet");
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    // The browser takes the focus from a disabled button.
    expect(button).toBeEnabled();
    await press(button);
    expect(demo.wallet.requests.filter(({ method }) => method === "eth_sendTransaction")).toHaveLength(1);
  });

  it("lists the first Polygon marketplace's permission over a collection", async () => {
    renderSettings({}, (demo) => approve(demo, 137, BOOK.collection, orderMarketplaces(137)[1]!));
    expect(await turnOff(/Original Decentraland Marketplace \(first version\) on Polygon/)).not.toHaveAttribute("aria-disabled");
    expect(rows()[0]).toContain("when a listing on the first version of the original Marketplace sells it.");
  });

  describe("once the wallet sent one on Ethereum", () => {
    const BIDS = requireContracts(CHAIN.ETHEREUM).bids!.address;
    const BUTTON = /Decentraland Offers on Ethereum/;
    const UNKNOWN = "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.";
    /** Pressed, and the wait for its receipt runs out. `chain` still knows the transaction unless told otherwise. */
    async function pending() {
      const demo = renderSettings({ walletChainId: 1 }, (d) => {
        allow(d, 1, BIDS);
        d.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: 1 });
        d.chain.minedTransactionCount = async () => 7n;
      });
      await press(await turnOff(BUTTON));
      await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
      vi.setSystemTime(Date.now() + 3_600_000);
      expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
      return demo;
    }
    const again = (demo: ReturnType<typeof createDemo>) => {
      cleanup();
      return render(<DemoShell demo={demo} path="/shop/settings"><SettingsPage /></DemoShell>);
    };

    it("and no receipt came, links it and sends no other, a reload included, until it is mined", async () => {
      const demo = await pending();
      const hash = [...demo.chain.transactions.keys()].at(-1)!;
      expect(screen.getByRole("link", { name: /^View transaction/ })).toHaveAttribute("href", expect.stringContaining(hash));
      expect(await turnOff(BUTTON)).toHaveAttribute("aria-disabled", "true");
      again(demo);
      expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
      expect(await turnOff(BUTTON)).toHaveAttribute("aria-disabled", "true");
      allow(demo, 1, BIDS, 0n);
      demo.chain.receipts.set(hash, "success");
      again(demo);
      expect(await screen.findByText("Nothing is on for your MANA or the items you have.")).toBeInTheDocument();
      expect(sentPermission(BOOK.buyer, `mana:1:${BIDS.toLowerCase()}`)).toBeNull();
      expect(demo.wallet.sent).toHaveLength(1);
    });

    it.each([
      ["it failed", (demo: ReturnType<typeof createDemo>) => void demo.chain.receipts.set([...demo.chain.transactions.keys()].at(-1)!, "reverted")],
      ["another took its place", (demo: ReturnType<typeof createDemo>) => void (demo.chain.minedTransactionCount = async () => 8n)],
    ])("can be turned off again once %s", async (_, end) => {
      const demo = await pending();
      end(demo);
      again(demo);
      await waitFor(async () => expect(await turnOff(BUTTON)).not.toHaveAttribute("aria-disabled"));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("sends nothing when another tab already did", async () => {
      const demo = renderSettings({ walletChainId: 1 }, (d) => {
        allow(d, 1, BIDS);
        d.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: 1 });
        d.chain.minedTransactionCount = async () => 7n;
      });
      const button = await turnOff(BUTTON);
      keepSentPermission(BOOK.buyer, `mana:1:${BIDS.toLowerCase()}`, `0x${"ab".repeat(32)}`);
      await press(button);
      expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
      expect(demo.wallet.sent).toHaveLength(0);
    });

    it("keeps the one another tab sent since, when this one's wait for its receipt runs out", async () => {
      const id = `mana:1:${BIDS.toLowerCase()}`;
      const later = `0x${"ab".repeat(32)}`;
      const demo = renderSettings({ walletChainId: 1 }, (d) => {
        allow(d, 1, BIDS);
        d.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: 1 });
        d.chain.minedTransactionCount = async () => 7n;
      });
      await press(await turnOff(BUTTON));
      await waitFor(() => expect(sentPermission(BOOK.buyer, id)?.hash).toBe([...demo.chain.transactions.keys()].at(-1)));
      keepSentPermission(BOOK.buyer, id, later);
      vi.setSystemTime(Date.now() + 3_600_000);
      await waitFor(() => expect(screen.getByRole("link", { name: /^View transaction/ })).toHaveAttribute("href", expect.stringContaining(later)));
      expect(sentPermission(BOOK.buyer, id)?.hash).toBe(later);
      expect(await turnOff(BUTTON)).toHaveAttribute("aria-disabled", "true");
      expect(demo.wallet.sent).toHaveLength(1);
    });

    /** On, and pressed: `then` runs as the permission is read right before the wallet would be asked. */
    async function pressed(then: (demo: ReturnType<typeof createDemo>) => void) {
      onTestFinished(() => onlineManager.setOnline(true));
      const demo = renderSettings({ walletChainId: 1 }, (d) => {
        allow(d, 1, BIDS);
        d.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: 1 });
        d.chain.minedTransactionCount = async () => 7n;
      });
      const button = await turnOff(BUTTON);
      await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
      const reader = demo.services.reader!;
      const call = reader.call.bind(reader);
      reader.call = async (...args) => (then(demo), call(...args));
      await press(button);
      return demo;
    }
    const LATER = `0x${"ab".repeat(32)}`;
    const RETRY = "That didn't go through. Try again.";

    it.each([
      ["another tab sent one", () => keepSentPermission(BOOK.buyer, `mana:1:${BIDS.toLowerCase()}`, LATER), UNKNOWN],
      ["the connection went", () => onlineManager.setOnline(false), RETRY],
      ["the permission can't be read", () => { throw new Error("down"); }, RETRY],
    ])("doesn't ask the wallet for another when, since the press, %s", async (_, then, said) => {
      const demo = await pressed(then);
      expect(await screen.findByRole("alert")).toHaveTextContent(said);
      expect(demo.wallet.sent).toHaveLength(0);
      expect((await turnOff(BUTTON)).hasAttribute("aria-disabled")).toBe(said === UNKNOWN);
    });

    // The site's wallet reads its account and network again before each request: twice for a transaction, once for a signature.
    describe.each([
      ["transaction", 1, BIDS, 2],
      ["signature for the relay", 137, MARKET, 1],
    ] as const)("asks for no %s", (_, chain, spender, last) => {
      it.each([
        ["another tab sent one", () => keepSentPermission(BOOK.buyer, `mana:${chain}:${spender.toLowerCase()}`, LATER), UNKNOWN],
        ["the connection went", () => onlineManager.setOnline(false), RETRY],
      ])("when, while the wallet's account is read, %s", async (_, then, said) => {
        onTestFinished(() => onlineManager.setOnline(true));
        // Counted from the press: the page reads the account as it opens too.
        let reads = Number.NaN;
        const demo = renderSettings({ walletChainId: chain }, (d) => {
          allow(d, chain, spender);
          d.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: chain });
          d.chain.minedTransactionCount = async () => 7n;
          const wallet = d.host.provider!()!;
          const request = wallet.request.bind(wallet);
          wallet.request = async (asked) => {
            const answer = await request(asked);
            if (asked.method === "eth_accounts" && ++reads === last) then();
            return answer;
          };
          d.host.provider = () => accountWallet(wallet, BOOK.buyer);
        });
        const button = await turnOff(/^Turn off/);
        await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
        reads = 0;
        await press(button);
        expect(await screen.findByRole("alert")).toHaveTextContent(said);
        expect(reads).toBe(last);
        expect([demo.wallet.sent, demo.relay.posts, demo.wallet.requests.filter(({ method }) => /sign|send/i.test(method))]).toEqual([[], [], []]);
        expect(sentPermission(BOOK.buyer, `mana:${chain}:${spender.toLowerCase()}`)?.hash).toBe(said === UNKNOWN ? LATER : undefined);
        expect((await turnOff(/^Turn off/)).hasAttribute("aria-disabled")).toBe(said === UNKNOWN);
      });
    });

    it("doesn't ask the wallet for one another tab made needless since the press: its row goes", async () => {
      const demo = await pressed((d) => allow(d, 1, BIDS, 0n));
      expect(await screen.findByText("Nothing is on for your MANA or the items you have.")).toBeInTheDocument();
      expect(demo.wallet.sent).toHaveLength(0);
    });

    it("sends nothing when the connection goes while it checks the one another tab sent, and can be pressed again after", async () => {
      onTestFinished(() => onlineManager.setOnline(true));
      const demo = renderSettings({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
      const button = await turnOff(BUTTON);
      await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
      keepSentPermission(BOOK.buyer, `mana:1:${BIDS.toLowerCase()}`, LATER);
      demo.chain.receipts.set(LATER, "reverted");
      const receipt = demo.chain.receipt.bind(demo.chain);
      demo.chain.receipt = async (...args) => {
        demo.chain.receipt = receipt;
        onlineManager.setOnline(false);
        return receipt(...args);
      };
      await press(button);
      expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
      expect(demo.wallet.sent).toHaveLength(0);
      await act(async () => onlineManager.setOnline(true));
      await press(await turnOff(BUTTON));
      await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    });

    it("sends nothing once the page is gone, when it goes while it checks the one another tab sent", async () => {
      const demo = renderSettings({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
      const button = await turnOff(BUTTON);
      keepSentPermission(BOOK.buyer, `mana:1:${BIDS.toLowerCase()}`, LATER);
      let checking = false;
      demo.chain.receipt = () => ((checking = true), new Promise(() => {}));
      await press(button);
      await waitFor(() => expect(checking).toBe(true));
      cleanup();
      await new Promise((done) => setTimeout(done, 100));
      expect(demo.wallet.sent).toHaveLength(0);
    });

    it("doesn't offer it again when it went through and the permission can't be read after", async () => {
      const demo = renderSettings({ walletChainId: 1 }, (d) => {
        allow(d, 1, BIDS);
        const { reader } = d.services;
        const call = reader!.call.bind(reader);
        reader!.call = async (...args) => {
          if (d.wallet.sent.length) throw new Error("down");
          return call(...args);
        };
      });
      await press(await turnOff(BUTTON));
      await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
      demo.chain.receipts.set([...demo.chain.transactions.keys()].at(-1)!, "success");
      expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
      expect(await turnOff(BUTTON)).toHaveAttribute("aria-disabled", "true");
    });
  });

  it("doesn't say it is still on when the wallet's own transaction is declined and the chain can't be read", async () => {
    const demo = renderSettings({ relay: "refuse" }, (d) => {
      allow(d, 137, MARKET);
      d.relay.state.refuseBody = { error: "high_congestion" };
      let declined = false;
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      provider.request = (asked) => (asked.method === "eth_sendTransaction" ? ((declined = true), Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 }))) : request(asked));
      const { reader } = d.services;
      const call = reader!.call.bind(reader);
      reader!.call = async (...args) => {
        if (declined) throw new Error("down");
        return call(...args);
      };
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    await press(await readyToPay());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("We couldn't tell whether this was turned off."));
    expect(screen.getByRole("alert")).not.toHaveTextContent("still on");
    expect(demo.relay.posts).toHaveLength(1);
  });

  it("doesn't say it didn't go through when the relay may have it and the wallet isn't asked to send it instead", async () => {
    const demo = renderSettings({ relay: "refuse" }, (d) => allow(d, 137, MARKET));
    Object.assign(demo.relay.state, { refuseEvidence: false, refuseStatus: 429, refuseBody: { code: "rate_limited" } });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't tell whether this was turned off.");
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("doesn't ask the wallet to send it when the relay's answer was lost but it turned it off", async () => {
    const demo = renderSettings({ relay: "down" }, (d) => {
      allow(d, 137, MARKET);
      const { fetchImpl } = d.services;
      d.services.fetchImpl = async (...args) => (allow(d, 137, MARKET, 0n), fetchImpl!(...args));
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByText("Nothing is on for your MANA or the items you have.")).toBeInTheDocument();
    expect(demo.relay.posts).toHaveLength(1);
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("doesn't say it didn't go through, nor ask the wallet to send it, when the connection goes while the relay is asked", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = renderSettings({ relay: "down" }, (d) => {
      allow(d, 137, MARKET);
      const { fetchImpl } = d.services;
      d.services.fetchImpl = async (...args) => (onlineManager.setOnline(false), fetchImpl!(...args));
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't tell whether this was turned off.");
    expect(demo.relay.posts).toHaveLength(1);
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("links the relay's transaction when its receipt never came, and sends no other", async () => {
    const demo = renderSettings({ confirm: "none" }, (d) => {
      approve(d, 137, BOOK.collection, MARKET);
      d.chain.transactionSender = async () => ({ from: MARKET, nonce: 7n, chainId: 137 });
      d.chain.minedTransactionCount = async () => 7n;
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1));
    // Until the wait for its receipt has begun, then run out.
    const link = await waitFor(() => {
      vi.setSystemTime(Date.now() + 3_600_000);
      return screen.getByRole("link", { name: /^View transaction/ });
    }, { timeout: 8000 });
    expect(link).toBeInTheDocument();
    expect(await turnOff(/Marketplace V3 on Polygon/i)).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText(/still on/)).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("says it is still on when the relay proved it sent nothing and the wallet's own transaction is declined", async () => {
    renderSettings({ relay: "refuse" }, (d) => {
      allow(d, 137, MARKET);
      d.relay.state.refuseBody = { error: "high_congestion" };
      const provider = d.host.provider!()!;
      const request = provider.request.bind(provider);
      provider.request = (asked) => (asked.method === "eth_sendTransaction" ? Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })) : request(asked));
    });
    await press(await turnOff(/Marketplace V3 on Polygon/i));
    await press(await readyToPay());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("You declined it in your wallet. It's still on."));
  });

  it("tells collections of the same name apart by their address, in the row and in its button", async () => {
    const [first, second, other] = ["11", "22", "33"].map((byte) => `0x${byte.repeat(20)}`) as [string, string, string];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      const contractAddress = new URL(String(url), "https://node.test").searchParams.get("contractAddress");
      return new Response(JSON.stringify({ data: [{ contractAddress, name: contractAddress === other ? "Solo" : "Neon Nights", creator: BOOK.reseller, chainId: 137, network: "MATIC" }], total: 1 }), { headers: { "content-type": "application/json" } });
    }));
    renderSettings(
      { handlers: { nfts: () => ({ data: [first, second, other].map((contractAddress) => ({ nft: { contractAddress, chainId: 137 } })) }), sales: () => ({ data: [], total: 0 }) } },
      (d) => {
        for (const contract of [first, second, other]) approve(d, 137, contract, MARKET);
      },
    );
    for (const [contract, short] of [[first, "0x1111"], [second, "0x2222"]] as const) {
      const button = await turnOff(new RegExp(`^Turn off All your items in Neon Nights \\(${short}.*Marketplace V3`));
      const link = within(button.closest("li")!).getByRole("link", { name: new RegExp(`^${short}`) });
      expect(link).toHaveAttribute("href", expect.stringContaining(contract));
    }
    const solo = await turnOff(/^Turn off All your items in Solo, /);
    expect(solo.closest("li")).not.toHaveTextContent("0x3333");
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

  /** The page, and the same one opened again with what it read before. */
  function reopened(demo: ReturnType<typeof createDemo>) {
    const shell = (page: ReactNode) => <DemoShell demo={demo} path="/shop/settings">{page}</DemoShell>;
    const { rerender } = render(shell(<SettingsPage />));
    return () => {
      rerender(shell(null));
      rerender(shell(<SettingsPage />));
    };
  }
  const NOTHING = "Nothing is on for your MANA or the items you have.";
  const OFFLINE = "You're offline. We'll check your permissions when you're back online.";

  it("says so too when one read as off before can't be read again, and lists it once it is read as on", async () => {
    let down = false;
    const demo = createDemo({ session: "web3", handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => ({ data: [], total: 0 }) } });
    const reader = demo.services.reader!;
    const call = reader.call.bind(reader);
    reader.call = async (...args) => {
      if (down && JSON.stringify(args).includes(MARKET.slice(2))) throw new Error("down");
      return call(...args);
    };
    const open = reopened(demo);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    // Turned on elsewhere, and the page opened again with what it read before.
    allow(demo, 137, MARKET);
    down = true;
    open();
    expect(await screen.findByText(/We couldn't check all your permissions/)).toBeInTheDocument();
    expect(screen.queryByText(NOTHING)).toBeNull();
    down = false;
    await press(screen.getByRole("button", { name: "Try again" }));
    expect(await turnOff(/Marketplace V3 on Polygon/i)).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/We couldn't check/)).toBeNull();
  });

  /** Read once, then opened again with that while the reads of `what` fail. */
  async function failing(what: "the permission" | "the sales", on: boolean) {
    let down = false;
    const demo = createDemo({
      session: "web3",
      handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => (down && what === "the sales" ? { status: 500, body: {} } : { data: [], total: 0 }) },
    });
    if (on) allow(demo, 137, MARKET);
    const reader = demo.services.reader!;
    const call = reader.call.bind(reader);
    let wait: Promise<void> | null = null;
    reader.call = async (...args) => {
      const asked = JSON.stringify(args).includes(MARKET.slice(2));
      if (asked) await wait;
      if (asked && down && what === "the permission") throw new Error("down");
      return call(...args);
    };
    const open = reopened(demo);
    await (on ? turnOff(/Marketplace V3 on Polygon/i) : screen.findByText(NOTHING));
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    down = true;
    open();
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull(), { timeout: 5000 });
    return { up: () => (down = false), hold: () => new Promise<() => void>((held) => (wait = new Promise((done) => held(done)))) };
  }

  it("doesn't say one may be missing when the one it can't read again is listed", async () => {
    await failing("the permission", true);
    expect(await turnOff(/Marketplace V3 on Polygon/i)).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/We couldn't check/)).toBeNull();
  });

  it("says one may be missing when the sales can't be read again, though it read them before", async () => {
    await failing("the sales", false);
    expect(await screen.findByText(/We couldn't check all your permissions/)).toBeInTheDocument();
    expect(screen.queryByText(NOTHING)).toBeNull();
  });

  it("says it is checking while it reads again one it couldn't, and that it is offline once the connection goes", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const { hold, up } = await failing("the permission", false);
    const answer = await hold();
    await press(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Checking your permissions…")).toBeInTheDocument();
    await act(async () => answer());
    // Still down: read again, now without a connection.
    const again = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    onlineManager.setOnline(false);
    await press(again);
    expect(await screen.findByText(OFFLINE)).toBeInTheDocument();
    expect(screen.queryByText(/We couldn't check/)).toBeNull();
    up();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
  });

  it.each([
    ["it read nothing yet", false],
    ["it read them as off before", true],
  ])("says it is offline, never that nothing is on, when %s, and reads them once it is back", async (_, before) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = createDemo({ session: "web3", handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => ({ data: [], total: 0 }) } });
    if (!before) onlineManager.setOnline(false);
    const open = reopened(demo);
    if (before) {
      expect(await screen.findByText(NOTHING)).toBeInTheDocument();
      onlineManager.setOnline(false);
      open();
    }
    allow(demo, 137, MARKET);
    expect(await screen.findByText(OFFLINE)).toHaveAttribute("role", "status");
    expect(screen.queryByText(NOTHING)).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await turnOff(/Marketplace V3 on Polygon/i)).not.toHaveAttribute("aria-disabled");
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
    expect(screen.queryByText("Checking your permissions…")).toBeNull();
  });

  it("sends nothing when pressed offline, nor once it is back, and can be pressed again then", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = renderSettings({}, (d) => allow(d, 137, MARKET));
    const button = await turnOff(/Marketplace V3 on Polygon/i);
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    onlineManager.setOnline(false);
    await press(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("That didn't go through. Try again.");
    expect(button).not.toHaveAttribute("aria-disabled");
    await act(async () => onlineManager.setOnline(true));
    await act(async () => new Promise((done) => setTimeout(done, 100)));
    expect([demo.relay.posts, demo.wallet.sent]).toEqual([[], []]);
    await press(button);
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
  });

  it("back in the window, reads again the permissions that were on and no others", async () => {
    onTestFinished(() => focusManager.setFocused(undefined));
    const read: string[] = [];
    let lists = 0;
    const list = () => (lists++, { data: [], total: 0 });
    const demo = renderSettings({ handlers: { nfts: list, sales: list } }, (d) => {
      allow(d, 137, MARKET);
      const reader = d.services.reader!;
      const call = reader.call.bind(reader);
      reader.call = async (...args) => (read.push(JSON.stringify(args)), call(...args));
    }, <FocusRefetches />);
    await turnOff(/Marketplace V3 on Polygon/i);
    await waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
    read.length = lists = 0;
    // Turned off in another tab.
    allow(demo, 137, MARKET, 0n);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(read).toEqual([expect.stringContaining(MARKET.slice(2))]);
    expect(lists).toBe(0);
  });

  it("says it is checking, never that nothing is on, while one read as off before is read again", async () => {
    const demo = createDemo({ session: "web3", handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => ({ data: [], total: 0 }) } });
    const reader = demo.services.reader!;
    const call = reader.call.bind(reader);
    let wait: Promise<void> | null = null;
    reader.call = async (...args) => {
      if (JSON.stringify(args).includes(MARKET.slice(2))) await wait;
      return call(...args);
    };
    const open = reopened(demo);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    let answer = () => {};
    wait = new Promise((done) => (answer = done));
    open();
    expect(await screen.findByText("Checking your permissions…")).toBeInTheDocument();
    // The others have answered by now.
    await act(async () => new Promise((done) => setTimeout(done, 100)));
    expect(screen.getByText("Checking your permissions…")).toBeInTheDocument();
    expect(screen.queryByText(NOTHING)).toBeNull();
    await act(async () => answer());
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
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
    expect(await turnOff(/Marketplace V3 on Polygon/i)).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/We couldn't check/)).toBeNull();
  });
});
