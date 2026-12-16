// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import type { Hex } from "viem";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { setShopClient } from "@shop/api/document-client";
import { MANA } from "@/features/shop/market/fixtures";
import { fakeShop, fakeWallet } from "@/features/shop/market/testing";
import { marketplaceOn } from "@/features/shop/market/testing-flags";
import { TxPendingError } from "@/features/shop/market/lib/tx";
import ImportListings from "@/features/shop/seller/components/ImportListings";
import { importListing, RelistFailedError } from "@/features/shop/seller/lib/import";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { StoryShell, testIdentity } from "./market-test-harness";

// The import itself (wallet prompts, the relay) is outside these tests: each one says how an item's import ends.
vi.mock("@/features/shop/seller/lib/import", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/shop/seller/lib/import")>();
  return { ...actual, importListing: vi.fn(), countConfirmations: vi.fn(async () => null) };
});

const listing = (oldTradeId: string, name: string, over: Record<string, unknown> = {}) => ({
  oldTradeId,
  listingType: "primary",
  contractAddress: BOOK.collection,
  itemId: oldTradeId.replace(/\D/g, ""),
  tokenId: null,
  name,
  thumbnail: "",
  rarity: "rare",
  category: "wearable",
  wearableCategory: null,
  manaWei: MANA(3),
  available: 25,
  network: "MATIC",
  chainId: 137,
  ...over,
});

/** The importable listings, one answer per read: the last one repeats. */
function importable(...answers: unknown[][]) {
  let reads = 0;
  const shop = fakeShop([
    { method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ body: { data: answers[Math.min(reads++, answers.length - 1)] } }) },
    { method: "POST", path: /^\/v1\/credit-quotes$/, reply: ({ body }) => ({ body: { amounts: ((body as { amounts?: string[] })?.amounts ?? []).map(() => "15") } }) },
  ]);
  setShopClient(shop.client);
  onTestFinished(() => setShopClient(null));
  return { reads: () => reads };
}

async function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StoryShell who="web3">
          <ImportListings />
        </StoryShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
  return screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
}

const UNLISTED = "Your old listing was removed, but listing it in the Shop failed. List it again from My Store.";

afterEach(() => {
  vi.mocked(importListing).mockReset();
  localStorage.clear();
});

/** The import under a signed-in account the test can sign out or switch, as the host page does. */
function mountAccounts() {
  const wallets = { a: fakeWallet(), b: fakeWallet({ key: `0x${"22".repeat(32)}` as Hex }) };
  let sign: (who: keyof typeof wallets | null) => void = () => {};
  function Host() {
    const [who, setWho] = useState<keyof typeof wallets | null>("a");
    sign = setWho;
    const wallet = who ? wallets[who] : null;
    return (
      <ShopWalletProvider host={{ identity: wallet ? testIdentity(wallet.address, 86_400_000) : null, walletKind: wallet ? "web3" : null, provider: wallet ? () => wallet : null }}>
        <ImportListings />
      </ShopWalletProvider>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return (who: keyof typeof wallets | null) => act(() => sign(who));
}

describe("the listing import keeps its outcome until the creator closes it", () => {
  it("keeps a failed relist and its recovery text when the listings refresh empty, and stays closed once closed", async () => {
    const reads = importable([listing("o1", "Neon Jacket")], []);
    vi.mocked(importListing).mockRejectedValueOnce(new RelistFailedError(new Error("relay down")));
    const dialog = await mount();
    fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
    // The refresh after the run finds nothing left to move: the panel says so, the dialog keeps the outcome.
    await waitFor(() => expect(reads.reads()).toBe(2));
    expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Bring your listings into the Shop" })).toBeInTheDocument();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(UNLISTED);
    expect(within(dialog).getByText("Neon Jacket")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps a failed row and a listed one when the refresh drops the failed row and another remains", async () => {
    importable([listing("o1", "Neon Jacket"), listing("o2", "Cyber Boots")], [listing("o3", "Laser Visor")]);
    vi.mocked(importListing).mockRejectedValueOnce(new RelistFailedError(new Error("relay down"))).mockResolvedValueOnce(undefined as never);
    const dialog = await mount();
    fireEvent.click(within(dialog).getByRole("button", { name: "List 2 items" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
    // The panel behind follows the refresh.
    expect(await screen.findByText(/^1 of your creations is listed in MANA only/)).toBeInTheDocument();
    const rows = within(dialog).getAllByTestId("shop-import-row");
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("Neon Jacket"), expect.stringContaining("Cyber Boots")]);
    expect(rows[1]).toHaveTextContent("Listed in the Shop");
    // The listed row stays done; the failed one can be tried again.
    expect(within(rows[1]!).getByRole("checkbox", { name: "Include Cyber Boots" })).toBeDisabled();
    expect(within(rows[0]!).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "List 1 item" })).toBeEnabled();
  });

  it("offers no way out of the dialog while a run is going, a resale's Change price included", async () => {
    onTestFinished(marketplaceOn());
    importable([listing("o1", "Neon Jacket"), listing("o2", "Resold Visor", { listingType: "secondary", itemId: null, tokenId: "42" })]);
    let finish!: () => void;
    vi.mocked(importListing).mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)) as never);
    const dialog = await mount();
    const owned = within(dialog).getByTestId("shop-import-owned");
    expect(within(owned).getByRole("link", { name: "Change price" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Listing…" })).toBeDisabled());
    expect(within(owned).queryByRole("link", { name: "Change price" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => finish());
    expect(await within(owned).findByRole("link", { name: "Change price" })).toBeInTheDocument();
  });

  describe("the session ends with the account", () => {
    for (const [label, away] of [["signed out", null], ["another account", "b"]] as const) {
      it(`does not reopen when the creator comes back from ${label}, and a new launch reads the rows afresh`, async () => {
        importable([listing("o1", "Neon Jacket")]);
        vi.mocked(importListing).mockRejectedValueOnce(new Error("relay down"));
        const sign = mountAccounts();
        fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
        const dialog = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
        fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent("relay down");
        sign(away);
        expect(screen.queryByRole("dialog")).toBeNull();
        sign("a");
        await act(async () => {});
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
        const again = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
        expect(within(again).queryByRole("alert")).toBeNull();
        expect(within(again).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeEnabled();
      });
    }
  });

  describe("an import that stops after its old listing started coming down", () => {
    /** The import of one item, up to its cancellation: the test says how it ends. */
    function startedCancelling() {
      let end!: { listed: () => void; failed: (e: unknown) => void };
      vi.mocked(importListing).mockImplementationOnce((_item, _price, { onPhase }) => {
        onPhase?.({ step: "cancelling" });
        return new Promise<never>((resolve, reject) => (end = { listed: () => resolve(undefined as never), failed: reject }));
      });
      return { listed: () => act(async () => end.listed()), failed: (e: unknown) => act(async () => end.failed(e)) };
    }
    async function list() {
      fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
      const dialog = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      await waitFor(() => expect(importListing).toHaveBeenCalled());
    }
    const LEFT = "Neon Jacket may not be for sale: its old listing was being replaced and we couldn't confirm the new one. If it isn't for sale, list it again from My Store.";

    it("is told to its creator when they come back to their account, and to nobody else, until dismissed", async () => {
      importable([listing("o1", "Neon Jacket")], []);
      const run = startedCancelling();
      const sign = mountAccounts();
      await list();
      sign("b");
      await run.failed(new RelistFailedError(new Error("This review ended")));
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-import-unlisted")).toBeNull();
      sign("a");
      const left = await screen.findByTestId("shop-import-unlisted");
      expect(left).toHaveTextContent(LEFT);
      fireEvent.click(within(left).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByTestId("shop-import-unlisted")).toBeNull();
      sign(null);
      sign("a");
      await act(async () => {});
      expect(screen.queryByTestId("shop-import-unlisted")).toBeNull();
    });

    it("is told after the page went away in the middle of it", async () => {
      importable([listing("o1", "Neon Jacket")], []);
      startedCancelling();
      mountAccounts();
      await list();
      cleanup();
      mountAccounts();
      expect(await screen.findByTestId("shop-import-unlisted")).toHaveTextContent(LEFT);
    });

    it("says nothing while the old listing is still there", async () => {
      importable([listing("o1", "Neon Jacket")]);
      startedCancelling();
      mountAccounts();
      await list();
      cleanup();
      mountAccounts();
      expect(await screen.findByRole("button", { name: "Review and list" })).toBeInTheDocument();
      expect(screen.queryByTestId("shop-import-unlisted")).toBeNull();
    });

    it.each([
      ["it was listed", null, false],
      ["its cancellation was declined", Object.assign(new Error("declined"), { code: 4001 }), false],
      ["its cancellation is still pending", new TxPendingError(`0x${"a".repeat(64)}`, "The cancellation"), true],
      ["the new listing failed", new RelistFailedError(new Error("relay down")), true],
    ])("once the dialog is closed because %s, says so only when the item may be unlisted", async (_, error, told) => {
      importable([listing("o1", "Neon Jacket")], []);
      const run = startedCancelling();
      mountAccounts();
      await list();
      await (error ? run.failed(error) : run.listed());
      const dialog = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
      // While the dialog is open it says how each item ended.
      expect(screen.queryByTestId("shop-import-unlisted")).toBeNull();
      await screen.findByTestId("shop-import-empty");
      fireEvent.click(within(dialog).getAllByRole("button", { name: error ? "Cancel" : "Close" })[0]!);
      expect(screen.queryAllByTestId("shop-import-unlisted")).toHaveLength(told ? 1 : 0);
    });
  });

  describe("a confirmed cancellation outlives later failures", () => {
    it("never cancels again after the old listing came down, keeps saying the item is unlisted, and lists it at last", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing)
        .mockRejectedValueOnce(new RelistFailedError(new Error("relay down")))
        .mockRejectedValueOnce(new Error("relay down again"))
        .mockResolvedValueOnce(undefined as never);
      const dialog = await mount();
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(2));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
      expect(vi.mocked(importListing).mock.calls.map(([, , opts]) => opts.cancelOld)).toEqual([true, false, false]);
    });

    it("still cancels on a retry when the first attempt failed before the old listing came down", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing).mockRejectedValueOnce(new Error("wallet closed")).mockResolvedValueOnce(undefined as never);
      const dialog = await mount();
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("wallet closed");
      expect(within(dialog).getByRole("alert")).not.toHaveTextContent(UNLISTED);
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
      expect(vi.mocked(importListing).mock.calls.map(([, , opts]) => opts.cancelOld)).toEqual([true, true]);
    });
  });
});
