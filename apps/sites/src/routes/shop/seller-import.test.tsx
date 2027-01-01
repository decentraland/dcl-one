// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { setShopClient } from "@shop/api/document-client";
import { MANA } from "@/features/shop/market/fixtures";
import { fakeChain, fakeShop, fakeWallet } from "@/features/shop/market/testing";
import { marketplaceOn } from "@/features/shop/market/testing-flags";
import { EarlierMayRunError, TxPendingError, WalletAccountChangedError } from "@/features/shop/market/lib/tx";
import ImportListings from "@/features/shop/seller/components/ImportListings";
import { importListing, OLD_LISTING_CHANGED_MESSAGE, OldListingChangedError, prepareImportRow, RelistFailedError } from "@/features/shop/seller/lib/import";
import type { Trade } from "@/features/shop/market/lib/trades";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { ReviewEndedError } from "@shop/model/review";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MetaTransactionError } from "@/features/shop/market/lib/metaTx";
import { GaslessCancelFailedError } from "@/features/shop/market/lib/trades";
import { cancellationMayBeSent, forgetSettled, movingListings, oldListingDown, type OldListing } from "@/features/shop/seller/lib/movingListings";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { StoryShell, testIdentity } from "./market-test-harness";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";

// The import itself (wallet prompts, the relay) is outside these tests: each one says how an item's import ends.
vi.mock("@/features/shop/seller/lib/import", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/shop/seller/lib/import")>();
  return { ...actual, importListing: vi.fn(), prepareImportRow: vi.fn(), countConfirmations: vi.fn(async () => null) };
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

async function mount(who: "web3" | "web2" = "web3") {
  const wallet = fakeWallet();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StoryShell who={who} wallet={wallet} host={who === "web2" ? { provider: () => wallet } : undefined}>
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
  vi.mocked(prepareImportRow).mockReset();
  setThirdwebSession(null);
  localStorage.clear();
});

/** The import under a signed-in account the test can sign out or switch, as the host page does. */
function mountAccounts() {
  const a = fakeWallet();
  // `mail`: an email account's sign-in, at the address of `a`.
  const wallets = { a, b: fakeWallet({ key: `0x${"22".repeat(32)}` as Hex }), mail: a };
  let sign: (who: keyof typeof wallets | null) => void = () => {};
  function Host() {
    const [who, setWho] = useState<keyof typeof wallets | null>("a");
    sign = setWho;
    const wallet = who ? wallets[who] : null;
    return (
      <ShopWalletProvider host={{ identity: wallet ? testIdentity(wallet.address, 86_400_000) : null, walletKind: wallet ? (who === "mail" ? "managed" : "web3") : null, provider: wallet ? () => wallet : null }}>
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

  describe("when the relay doesn't cover a step", () => {
    // The fee prompt reads Polygon before it enables the choice to pay.
    beforeEach(() => onTestFinished(fakeChain({ fee: {} })));

    const busy = () => new MetaTransactionError("The relay answered 503", "high_congestion", 503, true, { error: "high_congestion" }, true, undefined, { chainId: 137, from: fakeWallet().address as Hex, to: BOOK.collection as Hex, data: "0x12" });
    const HIGH_FEES = "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.";
    const paid = () => vi.mocked(importListing).mock.calls.map(([, , opts]) => opts.paid);
    const list = async (who: "web3" | "web2" = "web3") => {
      const dialog = await mount(who);
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "List 1 item" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      return dialog;
    };

    it("asks before the creator pays to remove the old listing, and does that row again with it paid", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing).mockRejectedValueOnce(new GaslessCancelFailedError(busy())).mockResolvedValueOnce(undefined as never);
      const dialog = await list();
      const pays = await within(dialog).findByTestId("shop-import-pays");
      expect(pays).toHaveTextContent(HIGH_FEES);
      expect(paid()).toEqual([undefined]);
      await payTheFee(pays);
      expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
      expect(paid()).toEqual([undefined, "cancellation"]);
    });

    it("asks for the collection's approval on its own once the old listing is down, and never removes that again", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing).mockRejectedValueOnce(new RelistFailedError(busy())).mockResolvedValueOnce(undefined as never);
      const dialog = await list();
      const pays = await within(dialog).findByTestId("shop-import-pays");
      expect(pays).toHaveTextContent(`Its old listing was removed. ${HIGH_FEES}`);
      await payTheFee(pays);
      await within(dialog).findByText("Listed in the Shop");
      expect(vi.mocked(importListing).mock.calls[1]![2]).toMatchObject({ paid: "approval", cancelOld: false });
    });

    it("leaves the row as it is when the creator tries again later", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing).mockRejectedValueOnce(new GaslessCancelFailedError(busy()));
      const dialog = await list();
      const later = await within(dialog).findByRole("button", { name: "Try again later" });
      // One choice at a time: listing waits for this row's.
      expect(within(dialog).queryByRole("button", { name: "List 1 item" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
      fireEvent.click(later);
      expect(within(dialog).getByRole("button", { name: "List 1 item" })).toBeInTheDocument();
      expect(within(dialog).queryByTestId("shop-import-pays")).toBeNull();
      expect(within(dialog).getByRole("alert")).toHaveTextContent("We couldn't remove its old listing right now, so nothing changed. Try again in a moment.");
      expect(importListing).toHaveBeenCalledTimes(1);
    });

    it("warns in the row of a try its wallet never answered, and does that row again only from its own button", async () => {
      importable([listing("o1", "Neon Jacket"), listing("o2", "Cyber Boots")]);
      const exit = { call: "0x1", open: ["a"], revision: "1", other: false, pays: false };
      vi.mocked(importListing)
        .mockRejectedValueOnce(new GaslessCancelFailedError(new EarlierMayRunError(undefined, true, undefined, exit)))
        .mockResolvedValue(undefined as never);
      const dialog = await mount();
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "List 2 items" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "List 2 items" }));
      const again = await within(dialog).findByRole("button", { name: "Try again" });
      expect(within(dialog).getByRole("alert")).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again. If it's pending in your wallet, cancel it there first.");
      await waitFor(() => expect(again).toBeEnabled());
      const before = vi.mocked(importListing).mock.calls.length;
      fireEvent.click(again);
      expect(importListing).toHaveBeenCalledTimes(before);
      await act(async () => void (await new Promise((r) => setTimeout(r, 600))));
      fireEvent.click(again);
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(before + 1));
      const [item, , opts] = vi.mocked(importListing).mock.calls.at(-1)!;
      expect([item.oldTradeId, opts.review.exit]).toEqual(["o1", exit]);
      expect(vi.mocked(importListing).mock.calls.slice(0, before).every(([, , o]) => o.review.exit === undefined)).toBe(true);
    });

    it("leaves a warned row out of List, which sends only the others", async () => {
      importable([listing("o1", "Neon Jacket"), listing("o2", "Cyber Boots")]);
      const exit = { call: "0x1", open: ["a"], revision: "1", other: false, pays: false };
      vi.mocked(importListing)
        .mockRejectedValueOnce(new GaslessCancelFailedError(new EarlierMayRunError(undefined, true, undefined, exit)))
        .mockRejectedValueOnce(new Error("rejected"))
        .mockResolvedValue(undefined as never);
      const dialog = await mount();
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "List 2 items" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "List 2 items" }));
      const list = await within(dialog).findByRole("button", { name: "List 1 item" });
      const row = within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" });
      expect(row).not.toBeChecked();
      expect(row).toBeDisabled();
      expect(within(dialog).getByRole("checkbox", { name: "Include Cyber Boots" })).toBeChecked();
      await waitFor(() => expect(list).toBeEnabled());
      const before = vi.mocked(importListing).mock.calls.length;
      fireEvent.click(list);
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(before + 1));
      expect(vi.mocked(importListing).mock.calls.at(-1)![0].oldTradeId).toBe("o2");
      expect(await within(dialog).findByRole("button", { name: "Try again" })).toBeInTheDocument();
    });

    it("never offers it once an earlier try may have removed the old listing", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(importListing)
        .mockImplementationOnce(async (_item, _price, opts) => {
          opts.onCancellation?.("may-be-sent");
          throw new GaslessCancelFailedError(new TypeError("Failed to fetch"));
        })
        .mockRejectedValueOnce(new GaslessCancelFailedError(busy()));
      const dialog = await list();
      await within(dialog).findByRole("alert");
      fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(2));
      await within(dialog).findByRole("alert");
      expect(within(dialog).queryByTestId("shop-import-pays")).toBeNull();
    });
  });

  it("tells the import which account confirmed it", async () => {
    importable([listing("o1", "Neon Jacket")]);
    vi.mocked(importListing).mockResolvedValueOnce(undefined as never);
    fireEvent.click(within(await mount()).getByRole("button", { name: "List 1 item" }));
    await waitFor(() => expect(importListing).toHaveBeenCalledTimes(1));
    expect(vi.mocked(importListing).mock.calls[0]![2]).toMatchObject({ account: fakeWallet().address });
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

  describe("a warning of an earlier try, once an email account signs in at the same address", () => {
    const exit = { call: "0x1", open: ["a"], revision: "1", other: false, pays: false };
    const mayRun = () => new RelistFailedError(new EarlierMayRunError(undefined, true, undefined, exit));
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
      return screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
    };
    const start = async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockImplementation(() => new Promise(() => {}));
      const sign = mountAccounts();
      fireEvent.click(within(await open()).getByRole("button", { name: "List 1 item" }));
      return sign;
    };
    /** Nothing of it is left to the email account, nor to the wallet's owner once back. */
    const gone = async (sign: Awaited<ReturnType<typeof start>>) => {
      const nothing = async () => {
        await act(async () => {});
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(document.body.textContent).not.toMatch(/last try/);
      };
      await nothing();
      expect(document.body.textContent).not.toMatch(/wallet/);
      sign("a");
      await nothing();
      expect(importListing).toHaveBeenCalledTimes(1);
      const list = within(await open()).getByRole("button", { name: "List 1 item" });
      vi.mocked(importListing).mockResolvedValueOnce(undefined as never);
      await waitFor(() => expect(list).toBeEnabled());
      fireEvent.click(list);
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(2));
      expect(vi.mocked(importListing).mock.calls[1]![2].review.exit).toBeUndefined();
    };

    it("goes with the wallet's sign-in", async () => {
      vi.mocked(importListing).mockRejectedValueOnce(mayRun());
      const sign = await start();
      expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
      sign("mail");
      await gone(sign);
    });

    it("isn't shown when it comes after the change", async () => {
      let fail!: (e: unknown) => void;
      vi.mocked(importListing).mockReturnValueOnce(new Promise<never>((_, reject) => (fail = reject)));
      const sign = await start();
      sign("mail");
      await act(async () => fail(mayRun()));
      await gone(sign);
    });
  });

  describe("an import that stops after its old listing started coming down", () => {
    type Step = Parameters<NonNullable<Parameters<typeof importListing>[2]["onCancellation"]>>[0];
    /** The next import, telling `steps` of its cancellation and then waiting: the test says how it ends. */
    function importing(...steps: Step[]) {
      let end!: { listed: () => void; failed: (e: unknown) => void };
      vi.mocked(importListing).mockImplementationOnce((_item, _price, { onCancellation }) => {
        for (const step of steps) onCancellation?.(step);
        return new Promise<never>((resolve, reject) => (end = { listed: () => resolve(undefined as never), failed: reject }));
      });
      return { listed: () => act(async () => end.listed()), failed: (e: unknown) => act(async () => end.failed(e)) };
    }
    const dialog = () => screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
    async function list() {
      const calls = vi.mocked(importListing).mock.calls.length;
      fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
      fireEvent.click(within(dialog()).getByRole("button", { name: "List 1 item" }));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(calls + 1));
    }
    const close = () => fireEvent.click(within(dialog()).getAllByRole("button", { name: /^(Cancel|Close)$/ })[0]!);
    const remount = () => {
      cleanup();
      return mountAccounts();
    };
    const GONE = "Neon Jacket may not be for sale: its old listing was removed and we couldn't confirm the new one. If it isn't for sale, list it again from My Store.";
    const UNSURE = "We couldn't confirm whether the old listing of Neon Jacket was removed.";
    const row = listing("o1", "Neon Jacket");
    const nothingSaid = () => [screen.queryByTestId("shop-import-unlisted"), screen.queryByTestId("shop-import-unsure")];

    it("is told to its creator when they come back to their account, and to nobody else, until dismissed", async () => {
      importable([row], []);
      const run = importing("may-be-sent", "confirmed");
      const sign = mountAccounts();
      await list();
      sign("b");
      await run.failed(new RelistFailedError(new Error("This review ended")));
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      expect(nothingSaid()).toEqual([null, null]);
      sign("a");
      const left = await screen.findByTestId("shop-import-unlisted");
      expect(left).toHaveTextContent(GONE);
      fireEvent.click(within(left).getByRole("button", { name: "Dismiss" }));
      expect(nothingSaid()).toEqual([null, null]);
      sign(null);
      sign("a");
      await act(async () => {});
      expect(nothingSaid()).toEqual([null, null]);
    });

    it("is told after the page went away in the middle of it, whatever the list still holds", async () => {
      // Its cancellation was seen on chain. The list lags behind it, then it doesn't.
      importable([row], [row], []);
      importing("may-be-sent", "confirmed");
      mountAccounts();
      await list();
      remount();
      expect(await screen.findByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
      // Not offered to import again: that listing is down.
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Review and list" })).toBeNull();
      remount();
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      expect(screen.getByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
    });

    it("isn't offered to import again once its creator dismissed it, until the list catches up", async () => {
      // The same stale row, read again and again, then gone, then a new listing of the same item.
      importable([row], [row], [row], [], [listing("o9", "Neon Jacket")]);
      importing("may-be-sent", "confirmed");
      mountAccounts();
      await list();
      remount();
      const left = await screen.findByTestId("shop-import-unlisted");
      await screen.findByTestId("shop-import-empty");
      fireEvent.click(within(left).getByRole("button", { name: "Dismiss" }));
      const onlyEmpty = async () => {
        expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
        expect(nothingSaid()).toEqual([null, null]);
        expect(screen.queryByRole("button", { name: "Review and list" })).toBeNull();
      };
      await onlyEmpty();
      // Both reads must be newer than the removal. Only the empty list can clear it.
      vi.setSystemTime(Date.now() + 1);
      remount();
      await onlyEmpty();
      expect(localStorage).not.toHaveLength(0);
      remount();
      await onlyEmpty();
      await waitFor(() => expect(localStorage).toHaveLength(0));
      remount();
      expect(await screen.findByRole("button", { name: "Review and list" })).toBeInTheDocument();
    });

    it("isn't offered again after it was listed, while the list still holds the old one", async () => {
      importable([row], [row]);
      const run = importing("may-be-sent", "confirmed");
      mountAccounts();
      await list();
      await run.listed();
      close();
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      remount();
      expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Review and list" })).toBeNull();
      expect(nothingSaid()).toEqual([null, null]);
    });

    it.each<[string, (account: string, old: OldListing) => void, "shop-import-unlisted" | "shop-import-unsure"]>([
      ["saw it come down", (account, old) => oldListingDown(account, old), "shop-import-unlisted"],
      ["doesn't know how its own ended", (account, old) => cancellationMayBeSent(account, "another tab's", old), "shop-import-unsure"],
    ])("a declined attempt erases only what it left when another tab %s", async (_, elsewhere, told) => {
      importable([row]);
      let decline!: () => void;
      vi.mocked(importListing).mockImplementationOnce((_item, _price, { onCancellation }) => {
        onCancellation?.("may-be-sent");
        return new Promise<never>((_resolve, reject) => {
          decline = () => {
            onCancellation?.("not-sent");
            reject(new Error("declined"));
          };
        });
      });
      mountAccounts();
      await list();
      elsewhere(fakeWallet().address, { id: "o1", name: "Neon Jacket", contractAddress: BOOK.collection, itemId: "1" });
      await act(async () => decline());
      close();
      expect(await screen.findByTestId(told)).toBeInTheDocument();
    });

    it("still isn't sure after a reload when the browser couldn't keep that it came down", async () => {
      importable([row]);
      let confirm!: () => void;
      vi.mocked(importListing).mockImplementationOnce((_item, _price, { onCancellation }) => {
        onCancellation?.("may-be-sent");
        confirm = () => onCancellation?.("confirmed");
        return new Promise<never>(() => {});
      });
      mountAccounts();
      await list();
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
      act(() => confirm());
      full.mockRestore();
      // What a new page would find: the attempt's own record, and not the one that was refused.
      expect(Object.keys(localStorage).filter((k) => k.includes(":attempt:"))).toHaveLength(1);
      const [held] = movingListings(fakeWallet().address);
      expect(held).toMatchObject({ id: "o1", state: "removed" });
      // Once there is room it is kept, and the attempt's record goes.
      oldListingDown(fakeWallet().address, held!);
      expect(Object.keys(localStorage)).toEqual([expect.stringMatching(/:o1:down$/)]);
    });

    it("is told when the listings can't be read", async () => {
      importable([row]);
      importing("may-be-sent", "confirmed");
      mountAccounts();
      await list();
      cleanup();
      setShopClient(fakeShop([{ method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ status: 503, body: { error: "down" } }) }]).client);
      mountAccounts();
      expect(await screen.findByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
      expect(await screen.findByTestId(/^shop-(error|outage)$/)).toHaveTextContent(/load your listings/);
    });

    it("says it isn't sure while a cancellation nobody saw end is still in the list, and checks again when asked", async () => {
      const reads = importable([row], [row], [row], []);
      const run = importing("may-be-sent");
      mountAccounts();
      await list();
      await run.failed(new TypeError("Failed to fetch"));
      await waitFor(() => expect(reads.reads()).toBe(2));
      // While the dialog is open it says how each item ended.
      expect(nothingSaid()).toEqual([null, null]);
      close();
      const unsure = screen.getByTestId("shop-import-unsure");
      expect(unsure).toHaveTextContent(UNSURE);
      fireEvent.click(within(unsure).getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(reads.reads()).toBe(3));
      fireEvent.click(await within(screen.getByTestId("shop-import-unsure")).findByRole("button", { name: "Check again" }));
      expect(await screen.findByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
      expect(screen.queryByTestId("shop-import-unsure")).toBeNull();
    });

    it("is told after a lost answer once the listings refresh empty", async () => {
      importable([row], []);
      const run = importing("may-be-sent");
      mountAccounts();
      await list();
      await run.failed(new TypeError("Failed to fetch"));
      await screen.findByTestId("shop-import-empty");
      close();
      expect(screen.getByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
    });

    it.each<[string, Step[]]>([
      ["before cancelling anything", []],
      ["with its own cancellation declined", ["may-be-sent", "not-sent"]],
    ])("keeps what an earlier attempt left unknown when the next one fails %s", async (_, steps) => {
      importable([row], [row], []);
      const first = importing("may-be-sent");
      mountAccounts();
      await list();
      await first.failed(new TxPendingError(`0x${"a".repeat(64)}`, "The cancellation"));
      close();
      const second = importing(...steps);
      await list();
      await second.failed(new Error("trades are down"));
      await screen.findByTestId("shop-import-empty");
      close();
      expect(screen.getByTestId("shop-import-unlisted")).toHaveTextContent(GONE);
    });

    it.each<[string, Step[], Error | null]>([
      ["it was listed", ["may-be-sent", "confirmed"], null],
      ["its cancellation was declined", ["may-be-sent", "not-sent"], new Error("declined")],
      ["nothing was asked of the wallet", [], new Error("trades are down")],
    ])("says nothing when %s", async (_, steps, error) => {
      importable([row], error ? [row] : []);
      const run = importing(...steps);
      mountAccounts();
      await list();
      await (error ? run.failed(error) : run.listed());
      close();
      await (error ? screen.findByRole("button", { name: "Review and list" }) : screen.findByTestId("shop-import-empty"));
      expect(nothingSaid()).toEqual([null, null]);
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
      expect(vi.mocked(importListing).mock.calls.every(([, , opts]) => !!opts.wallet && opts.wallet !== opts.provider)).toBe(true);
    });
  });

  it("says that the wallet is on another account, and names no purchase", async () => {
    importable([listing("o1", "Neon Jacket")]);
    vi.mocked(importListing).mockRejectedValueOnce(new WalletAccountChangedError());
    const dialog = await mount();
    fireEvent.click(within(dialog).getByRole("button", { name: "List 1 item" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.");
    expect(within(dialog).getByRole("button", { name: "List 1 item" })).toBeEnabled();
  });

  describe("an email account's import", () => {
    /** An old listing as read for a row: the import cancels only that one. */
    const read = (id: string): Trade => ({
      id,
      contract: latestOffChainMarketplace(CHAIN.POLYGON).address,
      chainId: CHAIN.POLYGON,
      network: "MATIC",
      type: "public_item_order",
      signer: BOOK.reseller,
      signature: `0x${"ab".repeat(65)}`,
      checks: { uses: 25, expiration: 1, effective: 0, salt: `0x${"11".repeat(32)}`, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [],
      received: [],
    });
    const listButton = (dialog: HTMLElement, n: number) => within(dialog).getByRole("button", { name: `List ${n} ${n === 1 ? "item" : "items"}` });

    it("reads each row's old listing first, lists nothing until all are read, then cancels each as read", async () => {
      importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots")]);
      const reads = new Map<string, (trade: Trade) => void>();
      vi.mocked(prepareImportRow).mockImplementation((item) => new Promise((resolve) => reads.set(item.oldTradeId, resolve)));
      vi.mocked(importListing).mockResolvedValue(undefined as never);
      const dialog = await mount("web2");
      expect(within(dialog).getAllByText("Checking your listing…")).toHaveLength(2);
      expect(listButton(dialog, 2)).toBeDisabled();
      await act(async () => reads.get("o1")!(read("o1")));
      expect(listButton(dialog, 2)).toBeDisabled();
      await act(async () => reads.get("o2")!(read("o2")));
      fireEvent.click(listButton(dialog, 2));
      await waitFor(() => expect(within(dialog).getAllByText("Listed in the Shop")).toHaveLength(2));
      const calls = vi.mocked(importListing).mock.calls;
      expect(calls.map(([item, , opts]) => [item.oldTradeId, opts.prepared?.trade.id])).toEqual([
        ["o1", "o1"],
        ["o2", "o2"],
      ]);
      // Each cancellation under a binding of its own, apart from the listing's.
      expect(calls[0]![2].prepared!.provider).not.toBe(calls[0]![2].provider);
      expect(calls[0]![2].prepared!.provider).not.toBe(calls[1]![2].prepared!.provider);
    });

    it("sends nothing for a row whose old listing changed or is gone, and lists the others once it is left out", async () => {
      importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots")]);
      vi.mocked(prepareImportRow).mockImplementation(async (item) => {
        if (item.oldTradeId === "o1") throw new OldListingChangedError();
        return read(item.oldTradeId);
      });
      vi.mocked(importListing).mockResolvedValue(undefined as never);
      const dialog = await mount("web2");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(OLD_LISTING_CHANGED_MESSAGE);
      expect(listButton(dialog, 2)).toBeDisabled();
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" }));
      fireEvent.click(listButton(dialog, 1));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(1));
      expect(vi.mocked(importListing).mock.calls[0]![0].oldTradeId).toBe("o2");
    });

    it("reads a listing that couldn't be read again when asked, and nothing else", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockRejectedValueOnce(new Error("unavailable (500)")).mockResolvedValueOnce(read("o1"));
      const dialog = await mount("web2");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("We couldn't check this listing.");
      expect(listButton(dialog, 1)).toBeDisabled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      expect([vi.mocked(prepareImportRow).mock.calls.length, vi.mocked(importListing).mock.calls.length]).toEqual([2, 0]);
    });

    /** The list's reads in turn, each answered once the test releases it: a status or the rows. */
    function importableHeld(...answers: (unknown[] | number)[]) {
      const gates = answers.map(() => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        return { held, release };
      });
      let reads = 0;
      const shop = fakeShop([
        {
          method: "GET",
          path: /^\/v3\/catalog\/importable$/,
          reply: async () => {
            const n = Math.min(reads++, answers.length - 1);
            await gates[n]!.held;
            const answer = answers[n]!;
            return typeof answer === "number" ? { status: answer, body: { error: "down" } } : { body: { data: answer } };
          },
        },
        { method: "POST", path: /^\/v1\/credit-quotes$/, reply: ({ body }) => ({ body: { amounts: ((body as { amounts?: string[] })?.amounts ?? []).map(() => "15") } }) },
      ]);
      setShopClient(shop.client);
      onTestFinished(() => setShopClient(null));
      gates[0]!.release();
      return { release: (n: number) => act(async () => gates[n]!.release()), reads: () => reads };
    }

    it("reads the list again once the dialog closes, and opens nothing until that read is back", async () => {
      const list = importableHeld([listing("o1", "Neon Jacket")], [listing("o1", "Neon Jacket", { manaWei: MANA(4) })]);
      vi.mocked(prepareImportRow).mockRejectedValueOnce(new OldListingChangedError()).mockImplementation(async (item) => read(item.oldTradeId));
      let dialog = await mount("web2");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(OLD_LISTING_CHANGED_MESSAGE);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(list.reads()).toBe(2));
      // The new read is out: the launcher waits for it instead of opening the list read before.
      expect(screen.queryByRole("button", { name: "Review and list" })).toBeNull();
      expect(screen.getByText("Looking for listings to move…")).toBeInTheDocument();
      expect(prepareImportRow).toHaveBeenCalledTimes(1);
      await list.release(1);
      fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
      dialog = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      expect(vi.mocked(prepareImportRow).mock.calls.map(([item]) => item.manaWei)).toEqual([MANA(3), MANA(4)]);
    });

    it("offers to read the list again when the read after closing fails, and opens the rows it then gets", async () => {
      const list = importableHeld([listing("o1", "Neon Jacket")], 503, [listing("o1", "Neon Jacket", { manaWei: MANA(4) })]);
      vi.mocked(prepareImportRow).mockRejectedValueOnce(new OldListingChangedError()).mockImplementation(async (item) => read(item.oldTradeId));
      const dialog = await mount("web2");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(OLD_LISTING_CHANGED_MESSAGE);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(list.reads()).toBe(2));
      await list.release(1);
      expect(screen.queryByRole("button", { name: "Review and list" })).toBeNull();
      await list.release(2);
      fireEvent.click(await screen.findByRole("button", { name: /^(Try again|Retry)$/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
      await waitFor(() => expect(prepareImportRow).toHaveBeenCalledTimes(2));
      expect(vi.mocked(prepareImportRow).mock.calls.map(([item]) => item.manaWei)).toEqual([MANA(3), MANA(4)]);
    });

    it("reads the rows again for a new sign-in of the same account, and lists under that one", async () => {
      importable([listing("o1", "Neon Jacket")]);
      let first = true;
      vi.mocked(prepareImportRow).mockImplementation(async (item, account) => {
        if (first) setThirdwebSession({ token: "example-session-2", address: account });
        first = false;
        return read(item.oldTradeId);
      });
      vi.mocked(importListing).mockResolvedValue(undefined as never);
      const dialog = await mount("web2");
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      expect(prepareImportRow).toHaveBeenCalledTimes(2);
      fireEvent.click(listButton(dialog, 1));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(1));
      expect(vi.mocked(importListing).mock.calls[0]![2].review.live()).toBe(true);
      // Its cancellation goes only through its own binding, never through the bare wallet.
      expect(vi.mocked(importListing).mock.calls[0]![2].wallet).toBeUndefined();
    });

    it("sends nothing more for a row whose cancellation may have gone out with no word of how it ended", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockImplementation(async (item) => read(item.oldTradeId));
      vi.mocked(importListing).mockImplementationOnce(async (_item, _price, opts) => {
        opts.onCancellation?.("may-be-sent");
        throw new Error("The relay didn't answer.");
      });
      const dialog = await mount("web2");
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      fireEvent.click(listButton(dialog, 1));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("We couldn't confirm whether its old listing was removed.");
      expect(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "List 0 items" })).toBeDisabled();
      expect(importListing).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["that ends a row before its turn", new ReviewEndedError()],
      ["its in-app wallet answers as another account", new WalletAccountChangedError()],
    ])("says the sign-in changed, in a listing's words, when %s", async (_what, ended) => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockImplementation(async (item) => read(item.oldTradeId));
      vi.mocked(importListing).mockRejectedValueOnce(new GaslessCancelFailedError(ended));
      const dialog = await mount("web2");
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      fireEvent.click(listButton(dialog, 1));
      expect(await within(dialog).findByText("Your sign-in changed before this listing was moved, so nothing changed. Try again.")).toBeInTheDocument();
      expect(within(dialog).queryByText(/purchase/i)).toBeNull();
    });

    it.each([
      ["a limit", "quota_reached", { error: "quota_reached", quota: 5 }, "You've used all 5 fee-free transactions this account gets in 24 hours. Try again later."],
      ["no limit", "relay_disabled", { error: "relay_disabled" }, "We couldn't remove its old listing right now, so nothing changed. Try again in a moment."],
    ])("lets a row be listed again once the relay says it sent nothing, naming %s", async (_, code, refusal, why) => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockImplementation(async (item) => read(item.oldTradeId));
      vi.mocked(importListing).mockImplementationOnce(async (_item, _price, opts) => {
        opts.onCancellation?.("may-be-sent");
        opts.onCancellation?.("not-sent");
        throw new GaslessCancelFailedError(new MetaTransactionError("The relay answered 503", code, 503, true, refusal, true));
      });
      const dialog = await mount("web2");
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      fireEvent.click(listButton(dialog, 1));
      expect(await within(dialog).findByText(why)).toBeInTheDocument();
      // It only tries again: an email account never pays a fee.
      expect(within(dialog).queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
      expect(movingListings(fakeWallet().address)).toEqual([]);
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      fireEvent.click(listButton(dialog, 1));
      await waitFor(() => expect(importListing).toHaveBeenCalledTimes(2));
    });

    describe("and a row whose cancellation may have gone out", () => {
      const UNSURE_ROW = "We couldn't confirm whether its old listing was removed. If it's still for sale, remove it from sale in Create, then put it on sale in My Store.";
      const DOWN = "Its old listing was already removed. If it isn't in the Shop yet, put it on sale in My Store.";
      const jacket = { id: "o1", name: "Neon Jacket", contractAddress: BOOK.collection, itemId: "1" };
      const reopen = async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Review and list" }));
        return screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
      };
      const closeDialog = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

      beforeEach(() => {
        vi.mocked(prepareImportRow).mockImplementation(async (item) => read(item.oldTradeId));
      });

      it("holds it after the dialog closes and opens again, and after its message is dismissed", async () => {
        // The list still holds the old listing: it lags behind the chain, so it says nothing of how the cancellation ended.
        importable([listing("o1", "Neon Jacket")]);
        vi.mocked(importListing).mockImplementationOnce(async (_item, _price, opts) => {
          opts.onCancellation?.("may-be-sent");
          throw new TypeError("Failed to fetch");
        });
        let dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
        fireEvent.click(listButton(dialog, 1));
        await waitFor(() => expect(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeDisabled());
        closeDialog(dialog);
        expect(await screen.findByTestId("shop-import-unsure")).toBeInTheDocument();
        dialog = await reopen();
        const held = async () => {
          expect(await within(dialog).findByText(UNSURE_ROW)).toBeInTheDocument();
          const box = within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" });
          expect(box).toBeDisabled();
          expect(box).not.toBeChecked();
          expect(within(dialog).getByLabelText("Price in Credits for Neon Jacket")).toBeDisabled();
          expect(within(dialog).getByRole("button", { name: "List 0 items" })).toBeDisabled();
        };
        await held();
        closeDialog(dialog);
        fireEvent.click(within(await screen.findByTestId("shop-import-unsure")).getByRole("button", { name: "Dismiss" }));
        expect(screen.queryByTestId("shop-import-unsure")).toBeNull();
        dialog = await reopen();
        await held();
        expect(importListing).toHaveBeenCalledTimes(1);
      });

      it("holds a row another tab left unsure while the dialog is open, before the run and at its turn in it", async () => {
        importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots"), listing("o3", "Neon Visor")]);
        const account = fakeWallet().address;
        // The first row's import is where another tab leaves the third one unsure: its turn comes after.
        vi.mocked(importListing).mockImplementation(async (item) => {
          if (item.oldTradeId === "o2") cancellationMayBeSent(account, "another tab's", { ...jacket, id: "o3", name: "Neon Visor" });
          return undefined as never;
        });
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 3)).toBeEnabled());
        act(() => cancellationMayBeSent(account, "another tab's", jacket));
        expect(await within(dialog).findByText(UNSURE_ROW)).toBeInTheDocument();
        expect(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeDisabled();
        fireEvent.click(listButton(dialog, 2));
        await waitFor(() => expect(within(dialog).getAllByText(UNSURE_ROW)).toHaveLength(2));
        expect(vi.mocked(importListing).mock.calls.map(([item]) => item.oldTradeId)).toEqual(["o2"]);
      });

      it("neither cancels nor lists a row whose old listing another tab took down while the dialog is open", async () => {
        importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots")]);
        vi.mocked(importListing).mockResolvedValue(undefined as never);
        const account = fakeWallet().address;
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 2)).toBeEnabled());
        // Unsure first, then seen down by the tab that sent it; the second row goes straight from ready to down.
        act(() => cancellationMayBeSent(account, "another tab's", jacket));
        expect(await within(dialog).findByText(UNSURE_ROW)).toBeInTheDocument();
        act(() => oldListingDown(account, jacket, true));
        act(() => oldListingDown(account, { ...jacket, id: "o2", name: "Neon Boots" }, true));
        expect(await within(dialog).findAllByText(DOWN)).toHaveLength(2);
        for (const name of ["Neon Jacket", "Neon Boots"]) {
          const box = within(dialog).getByRole("checkbox", { name: `Include ${name}` });
          expect(box).toBeDisabled();
          expect(box).not.toBeChecked();
        }
        expect(within(dialog).getByRole("button", { name: "List 0 items" })).toBeDisabled();
        expect(importListing).not.toHaveBeenCalled();
      });

      it("skips a row at its turn when another tab took its old listing down while an earlier row was moving", async () => {
        importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots")]);
        const account = fakeWallet().address;
        vi.mocked(importListing).mockImplementation(async (item) => {
          if (item.oldTradeId === "o1") oldListingDown(account, { ...jacket, id: "o2", name: "Neon Boots" }, true);
          return undefined as never;
        });
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 2)).toBeEnabled());
        fireEvent.click(listButton(dialog, 2));
        expect(await within(dialog).findByText(DOWN)).toBeInTheDocument();
        expect(vi.mocked(importListing).mock.calls.map(([item]) => item.oldTradeId)).toEqual(["o1"]);
      });

      it("keeps holding a row another tab moved once the list read after the run lets that tab's record go", async () => {
        const list = importableHeld([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots")], []);
        vi.mocked(importListing).mockResolvedValue(undefined as never);
        const account = fakeWallet().address;
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 2)).toBeEnabled());
        // Another tab moved the first row a moment ago: told, and seen down before the list is read again.
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now - 5_000);
        act(() => oldListingDown(account, jacket, true));
        clock.mockRestore();
        expect(await within(dialog).findByText(DOWN)).toBeInTheDocument();
        fireEvent.click(listButton(dialog, 1));
        await waitFor(() => expect(list.reads()).toBe(2));
        await list.release(1);
        expect(await screen.findByTestId("shop-import-empty")).toBeInTheDocument();
        // The list no longer holds it, so its record went: the dialog remembers what it saw.
        await waitFor(() => expect(movingListings(account).some((m) => m.id === "o1")).toBe(false));
        expect(within(dialog).getByText(DOWN)).toBeInTheDocument();
        expect(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeDisabled();
        expect(within(dialog).queryByRole("button", { name: "List 1 item" })).toBeNull();
        expect(vi.mocked(importListing).mock.calls.map(([item, , opts]) => [item.oldTradeId, opts.cancelOld])).toEqual([["o2", true]]);
      });

      it("skips a row at its turn that another tab moved and let go of while earlier rows were moving", async () => {
        importable([listing("o1", "Neon Jacket"), listing("o2", "Neon Boots"), listing("o3", "Neon Visor")]);
        const account = fakeWallet().address;
        const visor = { ...jacket, id: "o3", name: "Neon Visor" };
        vi.mocked(importListing).mockImplementation(async (item) => {
          if (item.oldTradeId === "o1") oldListingDown(account, visor, true);
          // Its record is let go before its turn, as a cleanup in another tab would.
          if (item.oldTradeId === "o2") forgetSettled(account, [], Date.now() + 1_000);
          return undefined as never;
        });
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 3)).toBeEnabled());
        fireEvent.click(listButton(dialog, 3));
        expect(await within(dialog).findByText(DOWN)).toBeInTheDocument();
        expect(movingListings(account).some((m) => m.id === "o3")).toBe(false);
        expect(vi.mocked(importListing).mock.calls.map(([item]) => item.oldTradeId)).toEqual(["o1", "o2"]);
      });

      describe("and another tab's change that reaches this one as storage events", () => {
        const keyOf = (account: string, id = "o1") => `dcl-shop-moving-listing:v1:${account.toLowerCase()}:${id}:down`;
        const downRecord = (over: Record<string, unknown> = {}) => JSON.stringify({ ...jacket, downAt: Date.now(), told: true, ...over });
        const deliver = (key: string, oldValue: string | null, newValue: string | null, storageArea: Storage = localStorage) =>
          act(() => void window.dispatchEvent(new StorageEvent("storage", { storageArea, key, oldValue, newValue })));
        const ready = async () => {
          importable([listing("o1", "Neon Jacket")]);
          vi.mocked(importListing).mockResolvedValue(undefined as never);
          const dialog = await mount("web2");
          await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
          return dialog;
        };
        const expectHeld = (dialog: HTMLElement) => {
          expect(within(dialog).getByText(DOWN)).toBeInTheDocument();
          expect(within(dialog).getByRole("checkbox", { name: "Include Neon Jacket" })).toBeDisabled();
          expect(within(dialog).queryByRole("button", { name: "List 1 item" })).toBeNull();
          expect(importListing).not.toHaveBeenCalled();
        };

        it("holds the row when each event arrives before the next change", async () => {
          const dialog = await ready();
          const key = keyOf(fakeWallet().address);
          const value = downRecord();
          localStorage.setItem(key, value);
          deliver(key, null, value);
          localStorage.removeItem(key);
          deliver(key, value, null);
          expectHeld(dialog);
        });

        it("holds the row when both events arrive once the record is already gone", async () => {
          const dialog = await ready();
          const key = keyOf(fakeWallet().address);
          const value = downRecord();
          deliver(key, null, value);
          expectHeld(dialog);
          deliver(key, value, null);
          expectHeld(dialog);
        });

        it("holds the row when only the cleanup's event arrives", async () => {
          const dialog = await ready();
          deliver(keyOf(fakeWallet().address), downRecord(), null);
          expectHeld(dialog);
        });

        it.each<[string, () => [key: string, value: string, area?: Storage]]>([
          ["another account's", () => [keyOf("0x00000000000000000000000000000000000000aa"), downRecord()]],
          ["another old listing's", () => [keyOf(fakeWallet().address, "o7"), downRecord()]],
          ["an attempt's, which didn't see it come down", () => [keyOf(fakeWallet().address), downRecord({ downAt: undefined })]],
          ["the session storage's", () => [keyOf(fakeWallet().address), downRecord(), sessionStorage]],
          ["an unreadable", () => [keyOf(fakeWallet().address), "{"]],
        ])("still offers the row after %s record", async (_whose, event) => {
          const dialog = await ready();
          const [key, value, area] = event();
          deliver(key, null, value, area);
          deliver(key, value, null, area);
          expect(within(dialog).queryByText(DOWN)).toBeNull();
          expect(listButton(dialog, 1)).toBeEnabled();
        });
      });

      it("lists a new listing of the same item, which is another old listing", async () => {
        cancellationMayBeSent(fakeWallet().address, "an earlier one", jacket);
        importable([listing("o9", "Neon Jacket")]);
        vi.mocked(importListing).mockResolvedValue(undefined as never);
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
        fireEvent.click(listButton(dialog, 1));
        expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
        expect(vi.mocked(importListing).mock.calls.map(([item]) => item.oldTradeId)).toEqual(["o9"]);
      });

      it("lists it with no cancellation once it is seen to come down", async () => {
        importable([listing("o1", "Neon Jacket")]);
        vi.mocked(importListing)
          .mockImplementationOnce(async (_item, _price, opts) => {
            opts.onCancellation?.("may-be-sent");
            opts.onCancellation?.("confirmed");
            throw new RelistFailedError(new Error("relay down"));
          })
          .mockResolvedValueOnce(undefined as never);
        const dialog = await mount("web2");
        await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
        fireEvent.click(listButton(dialog, 1));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
        fireEvent.click(listButton(dialog, 1));
        expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
        expect(vi.mocked(importListing).mock.calls.map(([, , opts]) => opts.cancelOld)).toEqual([true, false]);
      });
    });

    it("lists again with no cancellation once the old listing is down, whatever its read says now", async () => {
      importable([listing("o1", "Neon Jacket")]);
      vi.mocked(prepareImportRow).mockResolvedValueOnce(read("o1")).mockRejectedValue(new OldListingChangedError());
      vi.mocked(importListing).mockRejectedValueOnce(new RelistFailedError(new Error("relay down"))).mockResolvedValueOnce(undefined as never);
      const dialog = await mount("web2");
      await waitFor(() => expect(listButton(dialog, 1)).toBeEnabled());
      fireEvent.click(listButton(dialog, 1));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNLISTED);
      await waitFor(() => expect(prepareImportRow).toHaveBeenCalledTimes(2));
      fireEvent.click(listButton(dialog, 1));
      expect(await within(dialog).findByText("Listed in the Shop")).toBeInTheDocument();
      expect(vi.mocked(importListing).mock.calls.map(([, , opts]) => [opts.cancelOld, opts.prepared])).toEqual([
        [true, expect.objectContaining({ trade: read("o1") })],
        [false, undefined],
      ]);
    });
  });
});
