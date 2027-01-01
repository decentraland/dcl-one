// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { resetPendingPermissionsForTests } from "@/features/shop/market/lib/trades";

import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { MANA, sale } from "@/features/shop/market/fixtures";
import { COLLECTION_V2_ABI, ERC721_ABI, latestOffChainMarketplace, MARKETPLACE_ABI, COUPON_MANAGER_ABI, COUPON_MANAGERS } from "@shop/market/lib/contracts";
import { fakeChain, fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, StoryShell, testIdentity } from "./market-test-harness";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { CurrencyTips } from "@dcl/one-ui";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { ManaAmount } from "@/features/shop/market/components/kit";
import { SellerDiscountModal, salePrice } from "@/features/shop/seller/components/CreatorSales";
import { IssueModal } from "@/features/shop/seller/components/IssueModal";
import { PrimaryListModal } from "@/features/shop/seller/components/PrimaryListModal";
import { oldListingDown, useMovingListings } from "@/features/shop/seller/lib/movingListings";
import ImportListings, { ImportListingsView } from "@/features/shop/seller/components/ImportListings";
import { CollectionsTable, MyStoreView, SalesHistory, StoreTiles } from "@/features/shop/seller/pages/MyStore";
import { hashV1 } from "@/data/lib/catalyst/deployment";
import { MarketSignIn, ShopSignInPanel } from "@/features/shop/seller/pages/SellerSignIn";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import type { PublishableItem } from "@shop/market/collections";
import type { SaleableCollection } from "@shop/market/saleableCollections";
import type { ImportItem } from "@/features/shop/seller/lib/import";
import type { SalesSummary } from "@shop/market/sales";
import type { StoreStats } from "@shop/market/storeStats";
import { setShopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";
import { marketplaceOn } from "@/features/shop/market/testing-flags";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { confirmItemListed, purchasesChangeHands, resetConfirmedForTests } from "@/features/shop/market/lib/confirmed-sales";
import { failureProperties, reportShopFailure } from "@/features/shop/market/lib/failureReport";
import { saleChanged } from "@/data/lib/shop/sale-changes";

vi.mock("@/features/shop/market/lib/failureReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/shop/market/lib/failureReport")>()),
  reportShopFailure: vi.fn(async () => {}),
}));

vi.mock("@/features/shop/market/lib/confirmed-sales", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/shop/market/lib/confirmed-sales")>();
  return { ...actual, confirmItemListed: vi.fn(actual.confirmItemListed) };
});

const MY_STORE_FLAG = "dapps-shop-my-store";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const originalFetch = globalThis.fetch;
let restoreChain: (() => void) | null = null;
let deployed: FormData[] = [];
let builderCalls: string[] = [];

/** A template cover's bytes in these tests: its file name. */
const templateBytes = (path: string) => new TextEncoder().encode(path.split("/").pop()!);

/** The text of the one content file a store deployment carries (its cover), or null without one. */
async function deployedCover(form: FormData): Promise<string | null> {
  const id = form.get("entityId");
  const file = [...form.entries()].find(([key, value]) => key !== "entityId" && key !== id && value instanceof Blob)?.[1] as Blob | undefined;
  return file ? file.text() : null;
}

/** The deployed store entity's metadata. */
async function deployedMetadata(form: FormData) {
  const entityFile = [...form.entries()].find(([key]) => key === form.get("entityId"))?.[1] as Blob;
  return (JSON.parse(await entityFile.text()) as { metadata: { images: { name: string; file: string }[]; links: { name: string; url: string }[] } }).metadata;
}

/**
 * FileReader with reads the test finishes, fails, or lets run late. Installed for one test, with `held` the reads in the
 * order they started.
 */
function holdFileReads() {
  const held: { file: File; finish: () => Promise<void>; fail: () => void }[] = [];
  class HeldReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(file: File) {
      held.push({
        file,
        finish: async () => {
          this.result = `data:${file.type};base64,${btoa(await file.text())}`;
          act(() => this.onload?.());
        },
        fail: () => act(() => this.onerror?.()),
      });
    }
  }
  const original = globalThis.FileReader;
  globalThis.FileReader = HeldReader as unknown as typeof FileReader;
  onTestFinished(() => {
    globalThis.FileReader = original;
  });
  return held;
}

const picture = (name: string, text: string) => new File([text], name, { type: "image/png" });

const COLLECTION = { id: "col-1", name: "Neon Nights", eth_address: "", contract_address: BOOK.collection, is_published: true, is_approved: true };
const ITEMS = [
  { id: "i7", collection_id: "col-1", blockchain_item_id: "7", name: "Neon Jacket", rarity: "legendary", total_supply: 40, is_published: true, is_approved: true },
  { id: "i8", collection_id: "col-1", blockchain_item_id: "8", name: "Cyber Boots", rarity: "epic", total_supply: 10, is_published: true, is_approved: true },
];

// A permission kept in page memory by one test is not the next one's.
beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
});
beforeEach(() => {
  deployed = [];
  builderCalls = [];
  localStorage.clear();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    // A cover read in the browser, and the bundled template covers, whose bytes are their own file names here.
    if (String(url).startsWith("data:")) return originalFetch(url);
    const u = new URL(String(url), "http://x");
    if (/template-cover-\d\.\w+$/.test(u.pathname)) return new Response(templateBytes(u.pathname));
    if (u.pathname.endsWith("/content/entities/active"))
      return Response.json([{ content: [], metadata: { description: "Neon things", images: [], links: [{ name: "twitter", url: "https://www.twitter.com/neon" }] } }]);
    if (u.pathname.endsWith("/content/entities")) {
      deployed.push(init!.body as FormData);
      return new Response("{}");
    }
    if (u.pathname.includes("/builder-api/v1/")) {
      builderCalls.push(u.pathname);
      if (u.pathname.endsWith("/collections")) return Response.json({ data: [COLLECTION] });
      return Response.json({ data: ITEMS });
    }
    if (u.pathname.endsWith("/transactions")) return Response.json({ ok: true, txHash: `0x${"e".repeat(64)}` });
    throw new Error(`unexpected fetch ${u.pathname}`);
  }) as typeof fetch;
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "globalMinters" || fn === "isApprovedForAll" ? true : 0n) },
      [COUPON_MANAGERS.v3[CHAIN.POLYGON]!.address]: { abi: COUPON_MANAGER_ABI, answer: () => 0n },
      [COUPON_MANAGERS.v3[CHAIN.AMOY]!.address]: { abi: COUPON_MANAGER_ABI, answer: () => 0n },
    },
  });
});

afterEach(() => {
  restoreChain?.();
  globalThis.fetch = originalFetch;
  act(() => setShopCapabilities(null));
});

describe("Store settings: the owner's own store", () => {
  it("signed out: the sign-in gate", async () => {
    mountShop({ path: "/shop/store-settings", who: "signedOut" });
    expect(await screen.findByTestId("shop-signin-gate")).toHaveTextContent("Sign in to set up your store");
  });

  it("loads the saved store, validates links, and deploys the edited entity signed by the owner", async () => {
    const wallet = fakeWallet();
    mountShop({ path: "/shop/store-settings", who: "web2", wallet });
    const description = await screen.findByLabelText("Description");
    expect(description).toHaveValue("Neon things");
    expect(screen.getByLabelText("Twitter handle")).toHaveValue("neon");
    fireEvent.change(screen.getByLabelText("Website"), { target: { value: "http://insecure.example" } });
    expect(screen.getByText("Link should start with https://")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Website"), { target: { value: "https://neon.example" } });
    fireEvent.change(description, { target: { value: "Neon things, since 2021" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    const form = deployed[0]!;
    expect(form.get("entityId")).toMatch(/^bafkrei/);
    const entityFile = [...form.entries()].find(([key]) => key === form.get("entityId"))?.[1] as Blob;
    const entity = JSON.parse(await entityFile.text()) as { type: string; pointers: string[]; metadata: { owner: string; description: string; links: { name: string; url: string }[] } };
    expect(entity.type).toBe("store");
    expect(entity.pointers).toEqual([`urn:decentraland:off-chain:marketplace-stores:${wallet.address}`]);
    expect(entity.metadata).toMatchObject({ owner: wallet.address, description: "Neon things, since 2021" });
    expect(entity.metadata.links.map((l) => l.name)).toEqual(["website", "twitter"]);
  });

  describe("when the store can't be read", () => {
    let storeRead: () => Response;

    beforeEach(() => {
      const answer = globalThis.fetch;
      storeRead = () => new Response("busy", { status: 503 });
      globalThis.fetch = (async (url: string, init?: RequestInit) =>
        String(url).endsWith("/content/entities/active") ? storeRead() : answer(url, init)) as typeof fetch;
    });

    const saved = (description: string) => () => Response.json([{ content: [], metadata: { description, images: [], links: [] } }]);

    it("says so in place of an empty form, and Try again loads the store", async () => {
      mountShop({ path: "/shop/store-settings", who: "web2" });
      const failure = await screen.findByTestId("shop-error");
      expect(screen.queryByLabelText("Description")).not.toBeInTheDocument();
      storeRead = saved("Neon things");
      fireEvent.click(within(failure).getByRole("button", { name: "Try again" }));
      expect(await screen.findByLabelText("Description")).toHaveValue("Neon things");
    });

    it("keeps the open form and what was typed in it when only a later read fails", async () => {
      storeRead = saved("Neon things");
      const { client } = mountShop({ path: "/shop/store-settings", who: "web2" });
      fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, since 2021" } });
      storeRead = () => new Response("busy", { status: 503 });
      await act(() => client.invalidateQueries({ queryKey: ["store"] }));
      expect(client.getQueryCache().find({ queryKey: ["store"], exact: false })?.state.status).toBe("error");
      expect(screen.getByLabelText("Description")).toHaveValue("Neon things, since 2021");
      expect(screen.queryByTestId("shop-error")).not.toBeInTheDocument();
    });

    it.each([
      ["creator's", `/shop/items/creator/${BOOK.creator}`, "creator-page"],
      ["collection's", `/shop/collection/${BOOK.collection}`, "collection-page"],
    ])("shows the %s page without it", async (_whose, path, page) => {
      const catalogue: FakeRoute[] = [
        { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ body: { data: [{ contractAddress: BOOK.collection, name: "Neon Nights", creator: BOOK.creator, size: 2 }], total: 1 } }) },
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [], total: 0 } }) },
      ];
      mountShop({ path, who: "signedOut", routes: catalogue });
      expect(await screen.findByTestId(page)).toBeInTheDocument();
      await act(async () => {});
      expect(document.querySelector('img[src*="default-cover"]')).toBeInTheDocument();
      expect(screen.queryByTestId("shop-error")).not.toBeInTheDocument();
    });

    it("shows the creator page with the store just saved, and reads it only once there", async () => {
      let description = "Neon things";
      const read = vi.fn();
      storeRead = () => {
        read();
        return saved(description)();
      };
      const wallet = fakeWallet();
      const { router } = mountShop({ path: `/shop/items/creator/${wallet.address}`, who: "web2", wallet });
      expect(await screen.findByText("Neon things")).toBeInTheDocument();
      await act(() => router.navigate("/shop/store-settings"));
      fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, since 2021" } });
      description = "Neon things, since 2021";
      read.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Neon things, since 2021", { ignore: "textarea" })).toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("never offers the store from before a save again", async () => {
      storeRead = saved("Neon things");
      const { router } = mountShop({ path: "/shop/store-settings", who: "web2" });
      fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, since 2021" } });
      storeRead = () => new Response("busy", { status: 503 });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      // The page and not the address, which changes before the form leaves the screen.
      expect(await screen.findByTestId("creator-page")).toBeInTheDocument();
      expect(deployed).toHaveLength(1);
      await act(() => router.navigate("/shop/store-settings"));
      expect(await screen.findByTestId("shop-error")).toBeInTheDocument();
      expect(screen.queryByLabelText("Description")).not.toBeInTheDocument();
    });
  });

  it("does not save the store with an error page as its cover when the saved cover can't be read", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/content/entities/active"))
        return Response.json([{ content: [{ file: "cover/mine.png", hash: "bafkmine" }], metadata: { description: "Neon things", images: [{ name: "cover", file: "cover/mine.png" }], links: [] } }]);
      return String(url).endsWith("/content/contents/bafkmine") ? new Response("busy", { status: 503 }) : answer(url, init);
    }) as typeof fetch;
    mountShop({ path: "/shop/store-settings", who: "web2" });
    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, since 2021" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(deployed).toHaveLength(0);
    expect(screen.getByLabelText("Description")).toHaveValue("Neon things, since 2021");
  });

  it("says in words that the store couldn't be saved, and keeps the form", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => (init?.method === "POST" && String(url).endsWith("/content/entities") ? new Response("busy", { status: 503 }) : answer(url, init))) as typeof fetch;
    mountShop({ path: "/shop/store-settings", who: "web2" });
    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, since 2021" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const said = (await screen.findByText("We couldn't save your store. Try again.")).closest("[role]");
    expect(said).toHaveAttribute("role", "alert");
    expect(said).toHaveAttribute("data-tone", "error");
    expect(deployed).toHaveLength(0);
    expect(screen.getByLabelText("Description")).toHaveValue("Neon things, since 2021");
  });

  it("refuses a cover over 1MB, then saves a picked template and a handle under its address", async () => {
    const wallet = fakeWallet();
    mountShop({ path: "/shop/store-settings", who: "web2", wallet });
    await screen.findByLabelText("Description");
    const upload = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(upload, { target: { files: [new File([new Uint8Array(1_500_000)], "big.png", { type: "image/png" })] } });
    expect(await screen.findByText("Maximum cover size is 1MB; the image you chose is 1.5MB.")).toBeInTheDocument();
    // Read and chosen, so the store has changed: still not savable.
    expect(await screen.findByRole("radio", { name: "Your cover" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("radio", { name: "Template cover 2" })).toBeChecked();
    expect(screen.queryByText(/Maximum cover size/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Twitter handle"), { target: { value: "neon 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    const form = deployed[0]!;
    const entityFile = [...form.entries()].find(([key]) => key === form.get("entityId"))?.[1] as Blob;
    const entity = JSON.parse(await entityFile.text()) as { metadata: { images: { name: string; file: string }[]; links: { name: string; url: string }[] } };
    expect(entity.metadata.images).toEqual([{ name: "cover", file: "cover/template-cover-2.jpeg" }]);
    expect(entity.metadata.links).toContainEqual({ name: "twitter", url: "https://www.twitter.com/neon2" });
  });

  it("keeps refusing a cover over 1MB when it is chosen again, and a template stays savable", async () => {
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    const upload = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(upload, { target: { files: [new File([new Uint8Array(1_500_000)], "big.png", { type: "image/png" })] } });
    expect(await screen.findByRole("radio", { name: "Your cover" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("radio", { name: "Your cover" }));
    expect(screen.getByRole("radio", { name: "Your cover" })).toBeChecked();
    expect(screen.getByText("Maximum cover size is 1MB; the image you chose is 1.5MB.")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.submit(save.closest("form")!);
    await act(async () => {});
    expect(deployed).toHaveLength(0);
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    expect(await deployedCover(deployed[0]!)).toBe("template-cover-2.jpeg");
  });

  it("does not let a picture read late replace a template chosen meanwhile, and waits for a read before saving", async () => {
    const held = holdFileReads();
    mountShop({ path: "/shop/store-settings", who: "web2" });
    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, again" } });
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("mine.png", "MINE")] } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await held[0]!.finish();
    expect(screen.getByRole("radio", { name: "Template cover 2" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: "Your cover" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    expect(await deployedCover(deployed[0]!)).toBe("template-cover-2.jpeg");
  });

  it("keeps the newest of two pictures, chosen then dropped, whatever order their reads finish in", async () => {
    const held = holdFileReads();
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("first.png", "FIRST")] } });
    const uploader = screen.getByRole("button", { name: "Upload your own" }).parentElement!;
    fireEvent.drop(uploader, { dataTransfer: { files: [picture("second.png", "SECOND")] } });
    expect(held.map((read) => read.file.name)).toEqual(["first.png", "second.png"]);
    await held[1]!.finish();
    await held[0]!.finish();
    expect(screen.getByRole("radio", { name: "Your cover" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    expect(await deployedCover(deployed[0]!)).toBe("SECOND");
    expect((await deployedMetadata(deployed[0]!)).images).toEqual([{ name: "cover", file: "cover/second.png" }]);
  });

  it("says when a picture cannot be read, and lets the store be saved without it", async () => {
    const held = holdFileReads();
    mountShop({ path: "/shop/store-settings", who: "web2" });
    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Neon things, again" } });
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("broken.png", "X")] } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    held[0]!.fail();
    expect(screen.getByText("We couldn't read that picture. Try another one.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("checks an upload named like a template as the creator's own, and saves the template's bytes once it is chosen", async () => {
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("template-cover-2.jpeg", "LOOKALIKE")] } });
    expect(await screen.findByRole("radio", { name: "Your cover" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Template cover 2" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("radio", { name: "Template cover 2" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deployed).toHaveLength(1));
    expect(await deployedCover(deployed[0]!)).toBe("template-cover-2.jpeg");
  });

  it("recognises a saved template cover by its content, until the creator chooses another", async () => {
    const hash = await hashV1(templateBytes("template-cover-1.jpeg"));
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      String(url).endsWith("/content/entities/active")
        ? Response.json([{ content: [{ file: "cover/saved.jpeg", hash }], metadata: { description: "Neon things", images: [{ name: "cover", file: "cover/saved.jpeg" }], links: [] } }])
        : answer(url, init)) as typeof fetch;
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Template cover 1" })).toBeChecked());
    expect(screen.getByRole("radio", { name: "Your cover" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("radio", { name: "Template cover 2" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Template cover 1" })).not.toBeChecked();
  });

  it("keeps the saved template and a clean form when that template is clicked again, also over a pending upload", async () => {
    const held = holdFileReads();
    const hash = await hashV1(templateBytes("template-cover-1.jpeg"));
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      String(url).endsWith("/content/entities/active")
        ? Response.json([{ content: [{ file: "cover/saved.jpeg", hash }], metadata: { description: "Neon things", images: [{ name: "cover", file: "cover/saved.jpeg" }], links: [] } }])
        : answer(url, init)) as typeof fetch;
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Template cover 1" })).toBeChecked());
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 1" }));
    expect(screen.getByRole("radio", { name: "Template cover 1" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("mine.png", "MINE")] } });
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 1" }));
    await held[0]!.finish();
    expect(screen.getByRole("radio", { name: "Template cover 1" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Your cover" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("checks a saved picture of the creator's own uploaded under a template's name as theirs", async () => {
    const hash = await hashV1(new TextEncoder().encode("LOOKALIKE"));
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      String(url).endsWith("/content/entities/active")
        ? Response.json([{ content: [{ file: "cover/template-cover-2.jpeg", hash }], metadata: { description: "Neon things", images: [{ name: "cover", file: "cover/template-cover-2.jpeg" }], links: [] } }])
        : answer(url, init)) as typeof fetch;
    mountShop({ path: "/shop/store-settings", who: "web2" });
    expect(await screen.findByRole("radio", { name: "Your cover" })).toBeChecked();
    // Once the templates' hashes are read, too.
    await act(async () => {});
    expect(screen.getByRole("radio", { name: "Your cover" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Template cover 2" })).not.toBeChecked();
  });

  it("says which pictures it takes when a dropped file is of another type, and announces it", async () => {
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    const uploader = screen.getByRole("button", { name: "Upload your own" }).parentElement!;
    fireEvent.drop(uploader, { dataTransfer: { files: [new File(["GIF"], "moving.gif", { type: "image/gif" })] } });
    expect(screen.getByRole("alert")).toHaveTextContent("Use a PNG, JPEG or WebP picture.");
    expect(screen.getByRole("group", { name: "Store cover" })).toHaveAccessibleDescription("Use a PNG, JPEG or WebP picture.");
    expect(screen.queryByRole("radio", { name: "Your cover" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says a later picture could not be read, rather than the size of the one still chosen", async () => {
    const held = holdFileReads();
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    const upload = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(upload, { target: { files: [new File([new Uint8Array(1_500_000)], "big.png", { type: "image/png" })] } });
    await held[0]!.finish();
    expect(screen.getByRole("alert")).toHaveTextContent("Maximum cover size is 1MB; the image you chose is 1.5MB.");
    fireEvent.change(upload, { target: { files: [picture("broken.png", "X")] } });
    held[1]!.fail();
    expect(screen.getByRole("alert")).toHaveTextContent("We couldn't read that picture. Try another one.");
    expect(screen.queryByText(/Maximum cover size/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps the chosen cover when it is clicked again while a picture is read", async () => {
    const held = holdFileReads();
    mountShop({ path: "/shop/store-settings", who: "web2" });
    await screen.findByLabelText("Description");
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [picture("mine.png", "MINE")] } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Template cover 2" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await held[0]!.finish();
    expect(screen.getByRole("radio", { name: "Template cover 2" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: "Your cover" })).not.toBeInTheDocument();
  });
});

describe("Seller sign-in panels", () => {
  const panels = (onSignIn?: () => void) =>
    render(
      <ShopWalletProvider host={{ identity: null, walletKind: null, onSignIn }}>
        <ShopSignInPanel page="My Store" title="Sign in to view your store" body="See how your collections are selling." />
        <MarketSignIn />
      </ShopWalletProvider>,
    );

  it("both sign the visitor in through the host", () => {
    const onSignIn = vi.fn();
    panels(onSignIn);
    expect(screen.getByRole("heading", { name: "Sign in to view your store", level: 2 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(onSignIn).toHaveBeenCalledTimes(2);
  });

  it("offer no button a host without a sign-in could not answer", () => {
    panels();
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
  });
});

const summary = { total: 3, mints: 2, resales: 1, earnedWei: MANA(10), earnedUsd: "0", unpricedSales: 3, byCollection: [{ contractAddress: BOOK.collection, sold: 2, earnedWei: MANA(6), earnedUsd: "0", unpricedSales: 2 }], byItem: [], royalties: { resales: 4, volumeWei: MANA(40), royaltiesWei: MANA(3) } } satisfies SalesSummary;
const storeRoutes = (over: FakeRoute[] = []): FakeRoute[] => [
  ...over,
  { method: "GET", path: /^\/v[12]\/collections$/, reply: () => ({ body: { data: [], total: 0 } }) },
  { method: "GET", path: /^\/v1\/sales\/summary$/, reply: () => ({ body: { data: summary } }) },
  { method: "GET", path: /^\/v1\/sales$/, reply: () => ({ body: { data: [sale({ id: "s1" }), sale({ id: "s2", itemId: "8" })], total: 2 } }) },
  { method: "GET", path: /^\/v3\/catalog\/shop$/, reply: () => ({ body: { data: [{ listingType: "primary", itemId: "7", contractAddress: BOOK.collection, priceCredits: 25, tradeId: "t7", compareAtCredits: null, saleEndsAt: null }], total: 1 } }) },
  { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }], total: 1 } }) },
  { method: "GET", path: /^\/v1\/picks\/stats$/, reply: () => ({ body: { ok: true, data: [] } }) },
  { method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ body: { data: [] } }) },
];

describe("My store", () => {
  // As upstream, the dashboard opens only while decentraland.org's `dapps-shop-my-store` rollout is on.
  beforeEach(() => primeRemoteFlags({ [MY_STORE_FLAG]: true }));

  it("starts another wallet's store on its first page of Recent sales, not on the page the previous one was left on", async () => {
    const first = fakeWallet();
    const second = fakeWallet({ key: `0x${"33".repeat(32)}` as `0x${string}` });
    const reads: number[] = [];
    const mounted = mountShop({
      path: "/shop/my-store",
      who: "web2",
      wallet: first,
      routes: storeRoutes([
        {
          method: "GET",
          path: /^\/v1\/sales$/,
          // Six sales for the first seller, one for the second; each read pages on first/skip as the server does.
          reply: ({ url }) => {
            const isSecond = url.searchParams.get("seller") === second.address.toLowerCase();
            const count = isSecond ? 1 : 6;
            const take = Number(url.searchParams.get("first") ?? 1000);
            const skip = Number(url.searchParams.get("skip") ?? 0);
            if (isSecond && take === 5) reads.push(skip);
            return { body: { data: Array.from({ length: count }, (_, i) => sale({ id: `s${i}`, itemId: "7" })).slice(skip, skip + take), total: count } };
          },
        },
      ]),
    });
    await waitFor(() => expect(screen.getAllByTestId("store-sale")).toHaveLength(5));
    fireEvent.click(within(document.querySelector<HTMLElement>(".store-pager-sales")!).getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getAllByTestId("store-sale")).toHaveLength(1));
    mounted.rerender(
      <QueryClientProvider client={mounted.client}>
        <ShopWalletProvider host={{ ...mounted.host, identity: testIdentity(second.address) }}>
          <RouterProvider router={mounted.router} />
        </ShopWalletProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    await waitFor(() => expect(mounted.client.isFetching()).toBe(0));
    expect(reads.at(-1)).toBe(0);
    expect(screen.getAllByTestId("store-sale")).toHaveLength(1);
    expect(screen.queryByText("No sales in this period yet.")).toBeNull();
  });

  it("says Recent sales failed to load, and reads it again on Try again, rather than claiming nothing sold", async () => {
    let failing = true;
    mountShop({
      path: "/shop/my-store",
      who: "web3",
      routes: storeRoutes([
        {
          method: "GET",
          path: /^\/v1\/sales$/,
          // Only the five-row page of Recent sales fails; the period's own read, which the figures come from, answers.
          reply: ({ url }) =>
            url.searchParams.get("first") === "5" && failing
              ? { status: 503, body: { error: "Service Unavailable", message: "sales" } }
              : { body: { data: [sale({ id: "s1" }), sale({ id: "s2", itemId: "8" })], total: 2 } },
        },
      ]),
    });
    expect(await screen.findByTestId("store-sales-error", {}, { timeout: 5000 })).toHaveTextContent("Sales could not be loaded right now.");
    expect(screen.queryByText("No sales in this period yet.")).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByTestId("store-sale")).toHaveLength(2);
  });

  describe("when the sales can't be read", () => {
    const LIST = /^\/v1\/sales$/;
    const SUMMARY = /^\/v1\/sales\/summary$/;
    const DOWN = "We can't show your sales right now. Your collections and items are up to date.";
    const SOME = "We can't show some of your sales figures right now. Your collections and items are up to date.";
    let failing: RegExp[];
    const open = (path = "/shop/my-store", who: "web2" | "web3" = "web3") => {
      const answers = storeRoutes();
      const out = (reads: RegExp): FakeRoute => ({
        method: "GET",
        path: reads,
        reply: (request) =>
          failing.includes(reads)
            ? { status: 503, body: { error: "Service Unavailable", message: "sales", source: "sales-index" } }
            : (answers.find((route) => String(route.path) === String(reads))!.reply as (r: typeof request) => { body: unknown })(request),
      });
      return mountShop({ path, who, routes: storeRoutes([out(LIST), out(SUMMARY), { method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [] } }) }]) });
    };
    const notice = async (text: string) => {
      expect(await screen.findByTestId("store-sales-down")).toHaveTextContent(text);
      // One notice, with the one way to try again.
      expect(screen.getAllByRole("button", { name: "Try again" }).map((button) => button.parentElement!.parentElement!.textContent)).toEqual([`${text}Try again`]);
      expect(screen.queryByTestId("shop-outage")).toBeNull();
      expect(document.body.textContent).not.toMatch(/catching up|wallet/i);
    };
    const unknown = (tile: string) => {
      expect(screen.getByTestId(tile)).toHaveTextContent("Not available right now");
      expect(within(screen.getByTestId(tile)).getByTestId("store-unknown")).toBeInTheDocument();
      expect(within(screen.getByTestId(tile)).queryByText(/^\d/)).toBeNull();
    };

    it.each(["web2", "web3"] as const)("keeps the store, and tells no figure as zero, for a %s account", async (who) => {
      failing = [LIST, SUMMARY];
      open("/shop/my-store", who);
      await notice(DOWN);
      for (const tile of ["store-tile-sold", "store-tile-earnings"]) unknown(tile);
      expect(screen.getByTestId("store-tile-listed")).toHaveTextContent("1of 2");
      for (const panel of ["store-chart-unavailable", "store-best-unavailable", "store-sales-unavailable"]) expect(screen.getByTestId(panel)).toHaveTextContent("Not available right now");
      expect(screen.queryByTestId("store-chart-total")).toBeNull();
      expect(screen.queryByText(/No sales|Nothing/)).toBeNull();

      fireEvent.click(screen.getByTestId("store-tab-audience"));
      await notice(DOWN);
      for (const tile of ["store-tile-collectors", "store-tile-royalties"]) unknown(tile);
      expect(screen.getByTestId("store-buyers-unavailable")).toBeInTheDocument();
      expect(screen.queryByText(/Nobody has bought/)).toBeNull();

      fireEvent.click(screen.getByTestId("store-tab-collections"));
      await notice(DOWN);
      expect(within(screen.getByTestId("store-collection-earned")).getByTestId("store-unknown")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show the items in Neon Nights" }));
      const rows = screen.getAllByTestId("store-item");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(within(row).getByTestId("store-unknown")).toBeInTheDocument();
      expect(within(rows.find((row) => row.textContent?.includes("Cyber Boots"))!).getByTestId("store-item-list")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("store-tab-discounts"));
      expect(screen.queryByTestId("store-sales-down")).toBeNull();
    });

    it("reads them all again on Try again, with the store on screen meanwhile", async () => {
      failing = [LIST, SUMMARY];
      open();
      await notice(DOWN);
      const skeletons = vi.fn();
      const watch = new MutationObserver(() => screen.queryByTestId("store-skeleton") && skeletons());
      watch.observe(document.body, { childList: true, subtree: true });
      onTestFinished(() => watch.disconnect());
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Try again", busy: true })).toBeInTheDocument();
      await screen.findByRole("button", { name: "Try again", busy: false });
      await notice(DOWN);
      failing = [];
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.queryByTestId("store-sales-down")).toBeNull());
      expect(screen.getByTestId("store-tile-sold")).toHaveTextContent("3");
      expect(await screen.findAllByTestId("store-sale")).toHaveLength(2);
      expect(screen.getByTestId("store-chart-total")).toHaveTextContent("2");
      expect(skeletons).not.toHaveBeenCalled();
      // Each of the two failed reads is tried again after about 2 s.
    }, 20_000);

    it("doesn't call the items up to date when their status or a collection failed too, and Try again reads those as well", async () => {
      const STATUS = /^\/v3\/catalog\/shop$/;
      const ITEMS_READ = /^\/v3\/catalog\/items$/;
      failing = [LIST, SUMMARY, STATUS, ITEMS_READ];
      const answers = storeRoutes();
      const out = [LIST, SUMMARY, STATUS, ITEMS_READ].map((path): FakeRoute => ({
        method: "GET",
        path,
        reply: (request) => (failing.includes(path) ? { status: 503, body: { error: "Service Unavailable" } } : (answers.find((route) => String(route.path) === String(path))!.reply as (r: typeof request) => { body: unknown })(request)),
      }));
      mountShop({ path: "/shop/my-store", who: "web2", routes: storeRoutes(out) });
      const told = await screen.findByTestId("store-sales-down");
      await waitFor(() => expect(told).toHaveTextContent("We can't show all of your store right now."));
      expect(told).not.toHaveTextContent("up to date");
      unknown("store-tile-listed");
      expect(screen.getByTestId("store-tile-listed")).not.toHaveTextContent("Everything is listed");
      failing = [];
      fireEvent.click(within(told).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.queryByTestId("store-sales-down")).toBeNull());
      await waitFor(() => expect(screen.getByTestId("store-tile-listed")).toHaveTextContent("1of 2"));
    });

    it("says the dollar earnings are unavailable, not unpriced, when only the summary fails", async () => {
      failing = [SUMMARY];
      open();
      await notice(SOME);
      fireEvent.click(screen.getByTestId("store-currency-usd"));
      await waitFor(() => unknown("store-tile-earnings"));
      expect(within(screen.getByTestId("store-tile-earnings")).queryByTitle("No dollar rate for this day yet")).toBeNull();
      fireEvent.click(screen.getByTestId("store-tab-collections"));
      expect(within(screen.getByTestId("store-collection-earned")).getByTestId("store-unknown")).toBeInTheDocument();
      expect(screen.queryByTestId("store-sort-collections-earnings")).toBeNull();
    });

    it("keeps what the list tells when only the summary fails", async () => {
      failing = [SUMMARY];
      open();
      await notice(SOME);
      expect(screen.getByTestId("store-sold")).toHaveTextContent("2");
      expect(screen.getByTestId("store-chart-total")).toHaveTextContent("2");
      expect(await screen.findAllByTestId("store-sale")).toHaveLength(2);
      fireEvent.click(screen.getByTestId("store-tab-audience"));
      expect(screen.getByTestId("store-collectors")).toHaveTextContent("1");
      unknown("store-tile-royalties");
    });

    it("keeps what the summary tells when only the list fails", async () => {
      failing = [LIST];
      open();
      await notice(SOME);
      expect(screen.getByTestId("store-sold")).toHaveTextContent("3");
      expect(screen.getByTestId("store-earnings")).toHaveTextContent("10");
      for (const panel of ["store-chart-unavailable", "store-best-unavailable", "store-sales-unavailable"]) expect(screen.getByTestId(panel)).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("store-tab-audience"));
      unknown("store-tile-collectors");
      expect(screen.getByTestId("store-royalties")).toHaveTextContent("3");
    });

    it("still replaces the page when the catalogue is what fails", async () => {
      failing = [LIST, SUMMARY];
      const before = globalThis.fetch;
      globalThis.fetch = ((url: string, init?: RequestInit) => (String(url).includes("/builder-api/") ? Promise.resolve(new Response("{}", { status: 500 })) : before(url, init))) as typeof fetch;
      open();
      expect(await screen.findByTestId("shop-error", {}, { timeout: 5000 })).toHaveTextContent("We couldn't load your store.");
      expect(screen.queryByTestId("store-sales-down")).toBeNull();
      expect(screen.queryByTestId("store-tile-sold")).toBeNull();
    });

    it("loads the next page of Creations' recent sales as loading, not as unavailable, when only the summary fails", async () => {
      primeRemoteFlags({ [MY_STORE_FLAG]: false });
      let next: () => void = () => {};
      const held = new Promise<void>((go) => (next = go));
      mountShop({
        path: "/shop/my-items?section=creations",
        who: "web2",
        routes: storeRoutes([
          { method: "GET", path: SUMMARY, reply: () => ({ status: 503, body: { error: "Service Unavailable" } }) },
          { method: "GET", path: LIST, reply: async ({ url }) => {
            const skip = Number(url.searchParams.get("skip") ?? 0);
            if (skip) await held;
            return { body: { data: Array.from({ length: 12 }, (_, i) => sale({ id: `s${i}` })).slice(skip, skip + Number(url.searchParams.get("first") ?? 1000)), total: 12 } };
          } },
        ]),
      });
      expect(await screen.findByTestId("store-sales-down")).toHaveTextContent(SOME);
      const recent = screen.getByRole("region", { name: "Recent sales" });
      fireEvent.click(await within(recent).findByRole("button", { name: "Next" }));
      expect(await within(recent).findByText("Loading sales…")).toBeInTheDocument();
      expect(within(recent).queryByText("Not available right now")).toBeNull();
      next();
      expect(await within(recent).findByText(/Page 2 of/)).toBeInTheDocument();
    });

    it("keeps the collections in My Items' Creations too, with one notice", async () => {
      primeRemoteFlags({ [MY_STORE_FLAG]: false });
      failing = [LIST, SUMMARY];
      open("/shop/my-items?section=creations");
      await notice(DOWN);
      for (const tile of ["store-tile-sold", "store-tile-earnings", "store-tile-collectors", "store-tile-resales"]) unknown(tile);
      expect(screen.getByTestId("store-tile-listed")).toHaveTextContent("1");
      const row = screen.getByRole("button", { name: "Neon Nights" }).closest("tr")!;
      expect(within(row).getAllByTestId("store-unknown")).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Neon Nights" }));
      expect(screen.getAllByTestId("store-item")).toHaveLength(2);
      expect(within(screen.getByRole("region", { name: "Recent sales" })).getByText("Not available right now")).toBeInTheDocument();
    });
  });

  it("shows sales and MANA earnings, the collections with each item's Shop state, and lists an unlisted item for credits", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({
      path: "/shop/my-store",
      who: "web3",
      wallet,
      routes: storeRoutes([
        { method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "coupons index", source: "coupons" } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "p-1", contract: MARKET } } }) },
      ]),
    });
    // The overview: the tiles and the period's latest sales.
    expect(await screen.findByTestId("store-tile-sold")).toHaveTextContent("3");
    expect(screen.getByTestId("store-tile-earnings")).toHaveTextContent("10");
    // The previous period's summary is the same, so the tile reads the movement rather than its standing line.
    expect(screen.getByTestId("store-tile-earnings")).toHaveTextContent("no change");
    expect(builderCalls[0]).toBe(`/builder-api/v1/${wallet.address}/collections`);
    expect(await screen.findAllByTestId("store-sale")).toHaveLength(2);

    // The audience: what resales of the creator's items paid them.
    fireEvent.click(screen.getByTestId("store-tab-audience"));
    expect(await screen.findByTestId("store-tile-royalties")).toHaveTextContent(/3(?:[.]00)?\s*MANA/);

    // The collections: each item's Shop state, and an unlisted one put on sale for credits.
    fireEvent.click(screen.getByTestId("store-tab-collections"));
    fireEvent.click(await screen.findByRole("button", { name: "Show the items in Neon Nights" }));
    const items = await screen.findAllByTestId("store-item");
    expect(items.find((i) => i.textContent?.includes("Neon Jacket"))).toHaveTextContent(/On sale for\s*25/);
    const boots = items.find((i) => i.textContent?.includes("Cyber Boots"))!;
    expect(boots).toHaveTextContent("Not listed");
    // What an earlier import left unlisted: the one listed here is no longer told, the other still is.
    const left = (itemId: string) => ({ id: `old-${itemId}`, name: `Item ${itemId}`, contractAddress: BOOK.collection, itemId });
    for (const itemId of ["8", "9"]) oldListingDown(wallet.address, left(itemId));
    onTestFinished(() => localStorage.clear());
    fireEvent.click(within(boots).getByTestId("store-item-list"));
    fireEvent.change(await screen.findByPlaceholderText("10"), { target: { value: "15" } });
    expect(screen.getByText(/\$1\.50/)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Publish “Cyber Boots”" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Put on sale" }));
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent("15 Credits");
    expect(screen.getByRole("dialog", { name: "It’s on sale! 🎉" })).toBeInTheDocument();
    expect(posted[0]).toMatchObject({ type: "public_item_order", sent: [{ assetType: 4, itemId: "8" }], received: [{ assetType: 2, amount: "1500000000000000000", beneficiary: wallet.address }] });
    expect((posted[0] as { checks: { uses: number } }).checks.uses).toBe(990);
    const { result } = renderHook(() => useMovingListings(wallet.address));
    expect(result.current.map((m) => [m.id, m.told])).toEqual([["old-8", true], ["old-9", false]]);
  });

  describe("an item just put on sale, while the reads don't have it", () => {
    const LISTINGS = /^\/v3\/catalog\/shop$/;
    const ROWS = /^\/v3\/catalog\/items$/;
    const listing = (itemId: string, priceCredits: number) => ({ listingType: "primary", itemId, contractAddress: BOOK.collection, priceCredits, tradeId: itemId === "7" ? newId : `t${itemId}`, compareAtCredits: null, saleEndsAt: null });
    let newId = "t7";
    const onSale = (itemId: string) => ({ itemId, contractAddress: BOOK.collection, isOnSale: true, price: "1" });
    let known: [string, number][] = [];
    let rowsOnly = false;
    let reads = 0;
    /** What the Shop says of the listing itself; null while it can't be read. */
    let status: string | null = null;
    beforeEach(() => {
      [known, rowsOnly, reads, status, newId] = [[["7", 25]], false, 0, null, "t7"];
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
    });
    const open = (wallet: ReturnType<typeof fakeWallet>) =>
      mountShop({
        path: "/shop/my-store?tab=collections",
        who: "web3",
        wallet,
        routes: storeRoutes([
          { method: "GET", path: LISTINGS, reply: () => (reads++, { body: { data: known.filter(([id]) => !rowsOnly || id === "7").map(([id, price]) => listing(id, price)), total: known.length } }) },
          { method: "GET", path: ROWS, reply: () => ({ body: { data: known.map(([id]) => onSale(id)), total: known.length } }) },
          { method: "GET", path: /^\/v1\/trades\/p-1$/, reply: () => (status === null ? { status: 503, body: { error: "Service Unavailable" } } : { body: { ok: true, data: { id: "p-1", status } } }) },
          { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "p-1", contract: MARKET } } }) },
        ]),
      });
    const row = async (name: string) => {
      const show = await screen.findByRole("button", { name: /^(Show|Hide) the items in Neon Nights$/ });
      if (show.getAttribute("aria-label")?.startsWith("Show") ?? show.textContent?.startsWith("Show")) fireEvent.click(show);
      return (await screen.findAllByTestId("store-item")).find((i) => i.textContent?.includes(name))!;
    };
    const listed = (account: string, at = 15) => act(() => confirmItemListed({ account, contractAddress: BOOK.collection, itemId: "8", priceCredits: at, tradeId: "p-1" }));
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it("has it on sale at the price just published when the dialog says so, and reads on until the server's has it", async () => {
      open(fakeWallet());
      fireEvent.click(within(await row("Cyber Boots")).getByTestId("store-item-list"));
      fireEvent.change(await screen.findByPlaceholderText("10"), { target: { value: "15" } });
      fireEvent.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Put on sale" }));
      await screen.findByTestId("shop-primary-listed");
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      expect(within(await row("Cyber Boots")).queryByTestId("store-item-list")).toBeNull();
      // Read again and still not there: it stays.
      await pass(3_500);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      known = [["7", 25], ["8", 14]];
      await pass(6_500);
      await waitFor(async () => expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*14/));
      // From there on it is the server's to tell, and nothing more is read.
      const before = reads;
      await pass(60_000);
      expect(reads).toBe(before);
    });

    it("isn't taken for the old listing in MANA the reads may still tell of", async () => {
      const wallet = fakeWallet();
      [known, rowsOnly] = [[["7", 25], ["8", 0]], true];
      open(wallet);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*0\.00/);
      listed(wallet.address);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
    });

    it("offers no discount on its word alone", async () => {
      const wallet = fakeWallet();
      known = [];
      open(wallet);
      await row("Cyber Boots");
      listed(wallet.address);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      expect(screen.queryByRole("button", { name: /discount/i })).toBeNull();
      known = [["8", 15]];
      await pass(3_500);
      expect((await screen.findAllByRole("button", { name: /discount/i })).length).toBeGreaterThan(0);
    });

    // Collections are managed in a tab of their own, so nothing in this one hears of it.
    it.each(["cancelled", "sold"])("stops saying so when the listing is %s before the reads ever had it", async (end) => {
      const wallet = fakeWallet();
      status = "unknown";
      open(wallet);
      await row("Cyber Boots");
      listed(wallet.address);
      await pass(3_500);
      status = "open";
      await pass(6_500);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      status = end;
      await pass(12_500);
      expect(await row("Cyber Boots")).toHaveTextContent("Not listed");
      expect(within(await row("Cyber Boots")).getByTestId("store-item-list")).toBeInTheDocument();
      const before = reads;
      await pass(60_000);
      expect(reads).toBe(before);
    });

    it("says what the reads say once ten minutes pass without it", async () => {
      const wallet = fakeWallet();
      open(wallet);
      await row("Cyber Boots");
      listed(wallet.address);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      await pass(9 * 60_000);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      await pass(2 * 60_000);
      expect(await row("Cyber Boots")).toHaveTextContent("Not listed");
    });

    it("is another account's to tell nobody, and forgotten once its creator signs out", async () => {
      const wallet = fakeWallet();
      open(wallet);
      await row("Cyber Boots");
      listed(BOOK.reseller);
      expect(await row("Cyber Boots")).toHaveTextContent("Not listed");
      listed(wallet.address);
      expect(await row("Cyber Boots")).toHaveTextContent(/On sale for\s*15/);
      act(() => purchasesChangeHands(null, wallet.address));
      expect(await row("Cyber Boots")).toHaveTextContent("Not listed");
    });

    describe("after a change made in Create, in another tab", () => {
      let hidden = false;
      beforeEach(() => {
        hidden = false;
        const spy = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
        onTestFinished(() => spy.mockRestore());
      });
      /** Create writes in its own tab: this one hears of it from the browser. */
      const changed = (account: string, itemId: string, sale: string) => act(() => (saleChanged(account, BOOK.collection, itemId, sale), void window.dispatchEvent(new StorageEvent("storage"))));

      it("keeps an item taken off sale as the Shop has it, and reads on until the Shop has it off", async () => {
        const wallet = fakeWallet();
        open(wallet);
        expect(await row("Neon Jacket")).toHaveTextContent(/On sale for\s*25/);
        changed(wallet.address, "7", "off");
        await pass(1_000);
        expect(await row("Neon Jacket")).toHaveTextContent(/On sale for\s*25/);
        known = [];
        await pass(3_500);
        expect(await row("Neon Jacket")).toHaveTextContent("Not listed");
        const before = reads;
        await pass(60_000);
        expect(reads).toBe(before);
      });

      it.each([
        ["put on sale", "8", [["7", 25], ["8", 15]], "Cyber Boots", /On sale for\s*15/],
        ["given another price", "7", [["7", 30]], "Neon Jacket", /On sale for\s*30/],
      ] as const)("shows an item %s once the Shop has it", async (_what, itemId, next, name, text) => {
        const wallet = fakeWallet();
        open(wallet);
        await row(name);
        // The new listing has an id of its own.
        changed(wallet.address, itemId, itemId === "7" ? "credits:new-7" : "credits:t8");
        if (itemId === "7") newId = "new-7";
        known = next.map(([id, price]) => [id, price]);
        await pass(3_500);
        expect(await row(name)).toHaveTextContent(text);
      });

      it("reads a collection once however many of its items changed, not while the tab is hidden, and two minutes at most", async () => {
        const wallet = fakeWallet();
        open(wallet);
        await row("Neon Jacket");
        const opened = reads;
        hidden = true;
        changed(wallet.address, "7", "off");
        changed(wallet.address, "8", "credits:t8");
        await pass(1_000);
        expect(reads).toBe(opened);
        hidden = false;
        await pass(3_500);
        expect(reads).toBe(opened + 1);
        await pass(2 * 60_000);
        const after = reads;
        expect(after - opened).toBeLessThanOrEqual(7);
        await pass(5 * 60_000);
        expect(reads).toBe(after);
        expect(await row("Neon Jacket")).toHaveTextContent(/On sale for\s*25/);
      });

      it("reads nothing more for another account's change, nor with a storage that can't be read", async () => {
        const wallet = fakeWallet();
        open(wallet);
        await row("Neon Jacket");
        const opened = reads;
        changed(BOOK.reseller, "7", "off");
        await pass(10_000);
        localStorage.setItem("dcl-shop-sale-changes:v1", "{broken");
        act(() => void window.dispatchEvent(new StorageEvent("storage")));
        await pass(10_000);
        expect(reads).toBe(opened);
      });
    });
  });

  it("the discounts tab says when the creator's discounts cannot be read, and the tab follows the URL", async () => {
    mountShop({
      path: "/shop/my-store?tab=discounts",
      who: "web3",
      routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "coupons index", source: "coupons" } }) }]),
    });
    expect(await screen.findByTestId("store-discounts-error")).toBeInTheDocument();
    expect(screen.getByTestId("store-tab-discounts")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("group", { name: "Period", hidden: true }).closest("[data-hidden]")).not.toBeNull();
  });

  it("draws its skeleton while the catalogue and the sales are in flight, and the store settings say they are loading", async () => {
    const before = globalThis.fetch;
    globalThis.fetch = ((url: string, init?: RequestInit) =>
      String(url).includes("/builder-api/") || String(url).includes("/content/entities/active") ? new Promise<Response>(() => {}) : before(url, init)) as typeof fetch;
    const { PENDING } = await import("@/features/shop/market/testing");
    const view = mountShop({ path: "/shop/my-store", who: "web3", routes: [{ method: "GET", path: /^\/v1\/sales/, reply: PENDING }, { method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("store-skeleton")).toBeInTheDocument();
    view.unmount();
    mountShop({ path: "/shop/store-settings", who: "web3" });
    expect(await screen.findByText("Loading your store…")).toBeInTheDocument();
  });

  it("fills in a published collection the Builder left out, from the public feeds, and keeps the Builder's own", async () => {
    const missing = "0x" + "b".repeat(40);
    mountShop({
      path: "/shop/my-store?tab=collections",
      who: "web3",
      routes: storeRoutes([
        { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ body: { data: [{ contractAddress: missing, name: "Public capsule", creator: BOOK.creator, size: 1 }], total: 1 } }) },
        {
          method: "GET",
          path: /^\/v3\/catalog\/items$/,
          reply: ({ url }) => ({
            body: {
              data: url.searchParams.has("creator") ? [{ id: `${missing}-1`, name: "Public jacket", contractAddress: missing, itemId: "1", category: "upper_body", rarity: "rare", available: "2", thumbnail: "" }] : [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }],
              total: 1,
            },
          }),
        },
      ]),
    });
    await waitFor(() => expect(screen.getAllByTestId("store-collection-name").map((el) => el.textContent)).toEqual(expect.arrayContaining(["Neon Nights", "Public capsule"])));
  });

  it("shows a collection known only from the public feeds without offering a write on it, Ethereum or Polygon, and keeps the Builder's writable", async () => {
    const ethereum = "0x" + "b".repeat(40);
    const polygon = "0x" + "d".repeat(40);
    mountShop({
      path: "/shop/my-store?tab=collections",
      who: "web3",
      routes: storeRoutes([
        {
          method: "GET",
          path: /^\/v1\/collections$/,
          reply: () => ({ body: { data: [{ contractAddress: ethereum, name: "Ethereum capsule", network: "ETHEREUM", chainId: 1 }, { contractAddress: polygon, name: "Polygon capsule", network: "MATIC", chainId: 137 }], total: 2 } }),
        },
        {
          method: "GET",
          path: /^\/v3\/catalog\/items$/,
          reply: ({ url }) => ({
            body: {
              data: url.searchParams.has("creator")
                ? [
                    { id: `${ethereum}-1`, name: "Ethereum wearable", contractAddress: ethereum, itemId: "1", network: "ETHEREUM", chainId: 1, category: "upper_body", rarity: "rare", available: 2 },
                    { id: `${polygon}-1`, name: "Polygon wearable", contractAddress: polygon, itemId: "1", network: "MATIC", chainId: 137, category: "upper_body", rarity: "rare", available: 2 },
                  ]
                : [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }],
              total: 2,
            },
          }),
        },
      ]),
    });
    for (const name of ["Ethereum capsule", "Polygon capsule"]) {
      fireEvent.click(await screen.findByRole("button", { name: `Show the items in ${name}` }));
    }
    const earned = screen.getAllByTestId("store-collection").map((row) => [within(row).getByTestId("store-collection-name").textContent, within(row).getByTestId("store-collection-earned").querySelector("[data-network]")?.getAttribute("data-network")]);
    expect(Object.fromEntries(earned)).toMatchObject({ "Ethereum capsule": "ethereum", "Polygon capsule": "polygon" });
    const rows = await screen.findAllByTestId("store-item");
    for (const label of ["Ethereum wearable", "Polygon wearable"]) {
      const row = rows.find((r) => r.textContent?.includes(label))!;
      expect(within(row).queryByTestId("store-item-issue")).toBeNull();
      expect(within(row).queryByTestId("store-item-list")).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "Show the items in Neon Nights" }));
    const builderRows = (await screen.findAllByTestId("store-item")).filter((r) => r.textContent?.includes("Cyber Boots"));
    expect(within(builderRows[0]!).getByTestId("store-item-issue")).toBeInTheDocument();
  });

  it("My Items' Creations, with My Store off, shows a public-only collection read-only and keeps the Builder's writable", async () => {
    primeRemoteFlags({ [MY_STORE_FLAG]: false });
    const ethereum = "0x" + "b".repeat(40);
    mountShop({
      path: "/shop/my-items?section=creations",
      who: "web3",
      routes: storeRoutes([
        { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ body: { data: [{ contractAddress: ethereum, name: "Ethereum capsule", network: "ETHEREUM", chainId: 1 }], total: 1 } }) },
        {
          method: "GET",
          path: /^\/v3\/catalog\/items$/,
          reply: ({ url }) => ({
            body: {
              data: url.searchParams.has("creator")
                ? [{ id: `${ethereum}-1`, name: "Ethereum wearable", contractAddress: ethereum, itemId: "1", network: "ETHEREUM", chainId: 1, category: "upper_body", rarity: "rare", available: 2 }]
                : [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }],
              total: 1,
            },
          }),
        },
      ]),
    });
    const capsule = await screen.findByRole("button", { name: "Ethereum capsule" });
    expect(capsule).toHaveAttribute("aria-expanded", "false");
    const period = screen.getByRole("group", { name: "Period" });
    expect(within(period).getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(period).getByRole("button", { name: "7 days" }));
    expect(within(period).getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
    expect(within(period).getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(await screen.findByRole("button", { name: "Ethereum capsule" }));
    expect(screen.getByRole("button", { name: "Ethereum capsule" })).toHaveAttribute("aria-expanded", "true");
    const publicRow = (await screen.findAllByTestId("store-item")).find((row) => row.textContent?.includes("Ethereum wearable"))!;
    expect(within(publicRow).queryByRole("button", { name: "Issue copies" })).toBeNull();
    expect(within(publicRow).queryByRole("button", { name: "Put on sale" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Neon Nights" }));
    const builderRow = (await screen.findAllByTestId("store-item")).find((row) => row.textContent?.includes("Cyber Boots"))!;
    expect(within(builderRow).getByRole("button", { name: "Issue copies" })).toBeInTheDocument();
  });

  it.each([
    ["Ethereum first", [1, 137]],
    ["Polygon first", [137, 1]],
  ] as const)("shows one network for a public-only contract the feeds return on two (%s)", async (_order, chains) => {
    const twin = "0x" + "b".repeat(40);
    const label = (chain: number) => (chain === 1 ? "Ethereum" : "Polygon");
    mountShop({
      path: "/shop/my-store?tab=collections",
      who: "web3",
      routes: storeRoutes([
        { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ body: { data: chains.map((chainId) => ({ contractAddress: twin, name: `${label(chainId)} capsule`, chainId })), total: 2 } }) },
        {
          method: "GET",
          path: /^\/v3\/catalog\/items$/,
          reply: ({ url }) => ({
            body: {
              data: url.searchParams.has("creator")
                ? chains.map((chainId) => ({ id: `${twin}-1-${chainId}`, name: `${label(chainId)} wearable`, contractAddress: twin, itemId: "1", chainId, category: "upper_body", rarity: "rare", available: 2 }))
                : [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }],
              total: 2,
            },
          }),
        },
      ]),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show the items in Ethereum capsule" }));
    expect(screen.queryByRole("button", { name: "Show the items in Polygon capsule" })).toBeNull();
    const rows = (await screen.findAllByTestId("store-item")).map((row) => row.textContent ?? "");
    expect(rows.some((text) => text.includes("Ethereum wearable"))).toBe(true);
    expect(rows.some((text) => text.includes("Polygon wearable"))).toBe(false);
  });

  describe("when the two public feeds disagree on a contract's network", () => {
    const twin = "0x" + "b".repeat(40);
    const item = (chainId: number) => ({ id: `${twin}-1-${chainId}`, name: chainId === 1 ? "Ethereum wearable" : "Polygon wearable", contractAddress: twin, itemId: "1", chainId, network: chainId === 1 ? "ETHEREUM" : "MATIC", category: "upper_body", rarity: "rare", available: 2 });
    const named = (chainId: number) => ({ contractAddress: twin, name: chainId === 1 ? "Ethereum capsule" : "Polygon capsule", chainId, network: chainId === 1 ? "ETHEREUM" : "MATIC" });
    const store = (names: object[], items: object[]) =>
      mountShop({
        path: "/shop/my-store?tab=collections",
        who: "web3",
        routes: storeRoutes([
          { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ body: { data: names, total: names.length } }) },
          { method: "GET", path: /^\/v3\/catalog\/items$/, reply: ({ url }) => ({ body: { data: url.searchParams.has("creator") ? items : [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }], total: items.length } }) },
        ]),
      });

    it("does not name the Ethereum items after the Polygon collection when only Polygon's name came back", async () => {
      store([named(137)], [item(1), item(137)]);
      await screen.findByRole("button", { name: "Show the items in Neon Nights" });
      expect(screen.queryByRole("button", { name: "Show the items in Polygon capsule" })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Show the items in Ethereum wearable" }));
      const rows = (await screen.findAllByTestId("store-item")).map((row) => row.textContent ?? "");
      expect(rows.some((text) => text.includes("Ethereum wearable"))).toBe(true);
    });

    it("does not name the Polygon item after the Ethereum collection when Ethereum has no item", async () => {
      store([named(1), named(137)], [item(137)]);
      fireEvent.click(await screen.findByRole("button", { name: "Show the items in Polygon capsule" }));
      expect(screen.queryByRole("button", { name: "Show the items in Ethereum capsule" })).toBeNull();
      const rows = (await screen.findAllByTestId("store-item")).map((row) => row.textContent ?? "");
      expect(rows.some((text) => text.includes("Polygon wearable"))).toBe(true);
    });
  });

  it("keeps the Builder's catalogue when the public feeds fail", async () => {
    mountShop({
      path: "/shop/my-store?tab=collections",
      who: "web3",
      routes: storeRoutes([
        { method: "GET", path: /^\/v1\/collections$/, reply: () => ({ status: 500, body: { error: "boom" } }) },
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: ({ url }) => (url.searchParams.has("creator") ? { status: 500, body: { error: "boom" } } : { body: { data: [{ itemId: "7", contractAddress: BOOK.collection, isOnSale: true, price: "1" }], total: 1 } }) },
      ]),
    });
    await waitFor(() => expect(screen.getAllByTestId("store-collection-name").map((el) => el.textContent)).toEqual(["Neon Nights"]));
  });

  it("a discount link opens the form on that collection once, and not for a collection that cannot take one or with discounts off", async () => {
    const view = mountShop({ path: `/shop/my-store?tab=collections&discount=${BOOK.collection.toUpperCase().replace("0X", "0x")}`, who: "web3", routes: storeRoutes() });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    view.unmount();
    mountShop({ path: `/shop/my-store?tab=collections&discount=0x${"c".repeat(40)}`, who: "web3", routes: storeRoutes() });
    await screen.findByTestId("store-new-discount");
    expect(screen.queryByRole("dialog")).toBeNull();
    document.body.innerHTML = "";
    setShopCapabilities({ creatorSales: false });
    mountShop({ path: `/shop/my-store?tab=collections&discount=${BOOK.collection}`, who: "web3", routes: storeRoutes() });
    await screen.findAllByTestId("store-collection");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  describe("ending a discount while the wallet is slow to answer", () => {
    function runningSale(signer: string) {
      return {
        id: "audit",
        signer,
        chainId: CHAIN.POLYGON,
        network: "MATIC",
        checks: { uses: 10, expiration: Date.now() + 86_400_000, effective: Date.now() - 4000, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
        couponManager: COUPON_MANAGERS.v2[CHAIN.POLYGON]!.address,
        couponAddress: "0xc914507fe297b2dddd1232ac3a8903f1c125e794",
        discountType: 1,
        discount: 200_000,
        root: "0x" + "11".repeat(32),
        collections: [BOOK.collection],
        signature: "0x" + "22".repeat(65),
        createdAt: Date.now(),
        state: null,
        status: "active",
      };
    }

    async function confirmWithAPausedWallet() {
      const wallet = fakeWallet();
      mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [runningSale(wallet.address)] } }) }]) });
      fireEvent.click(await screen.findByTestId("creator-sale-end"));
      const request = wallet.request.bind(wallet);
      let release!: () => void;
      let paused = false;
      const held = new Promise<void>((resolve) => (release = resolve));
      wallet.request = (async (args: { method: string }) => {
        if (args.method === "eth_chainId" && !paused) {
          paused = true;
          await held;
        }
        return request(args as never);
      }) as typeof wallet.request;
      fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
      await waitFor(() => expect(paused).toBe(true));
      return { wallet, release };
    }

    it("counts an End the creator declines as one end_sale failure, on the discount's chain", async () => {
      vi.mocked(reportShopFailure).mockClear();
      const wallet = fakeWallet();
      const declined = Object.assign(new Error("User rejected the request."), { code: 4001 });
      const request = wallet.request.bind(wallet);
      wallet.request = (async (args: { method: string }) => (args.method === "eth_sendTransaction" ? Promise.reject(declined) : request(args as never))) as typeof wallet.request;
      mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [runningSale(wallet.address)] } }) }]) });
      fireEvent.click(await screen.findByTestId("creator-sale-end"));
      fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
      await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
      expect(await screen.findByTestId("creator-sale-end-error")).toHaveTextContent("Couldn’t end the discount. Please try again.");
      expect(reportShopFailure).toHaveBeenCalledWith(expect.objectContaining({ flow: "end_sale", chainId: CHAIN.POLYGON, account: "web3" }));
      expect(wallet.sent).toHaveLength(0);
    });

    it("warns after a try the wallet never answered, and sends one more only when it is pressed again", async () => {
      const wallet = fakeWallet();
      const request = wallet.request.bind(wallet);
      let asked = 0;
      wallet.request = (async (args: { method: string }) => {
        if (args.method === "eth_sendTransaction" && asked++ === 0) throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 });
        return request(args as never);
      }) as typeof wallet.request;
      mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [runningSale(wallet.address)] } }) }]) });
      fireEvent.click(await screen.findByTestId("creator-sale-end"));
      const press = async () => {
        await waitFor(() => expect(screen.getByTestId("creator-sale-end-confirm")).toBeEnabled());
        fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
      };
      await press();
      await screen.findByTestId("creator-sale-end-error");
      expect([asked, wallet.sent.length]).toEqual([1, 0]);
      await press();
      await waitFor(() => expect(screen.getByTestId("creator-sale-end-error")).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again. If it's pending in your wallet, cancel it there first. If your last try also goes through, you may pay the network fee twice."));
      expect(screen.getByTestId("creator-sale-end-confirm")).toHaveTextContent("Try again");
      // The second click of the press that brought it.
      await press();
      expect(asked).toBe(1);
      await act(async () => void (await new Promise((r) => setTimeout(r, 600))));
      await press();
      await waitFor(() => expect(screen.getByTestId("creator-sale")).toHaveAttribute("data-status", "cancelled"));
      expect([asked, wallet.sent.length]).toEqual([2, 1]);
    });

    it("asks the wallet for nothing when it is on another account, and says so", async () => {
      vi.mocked(reportShopFailure).mockClear();
      const wallet = fakeWallet();
      const request = wallet.request.bind(wallet);
      mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [runningSale(wallet.address)] } }) }]) });
      fireEvent.click(await screen.findByTestId("creator-sale-end"));
      wallet.request = (async (args: { method: string }) => (args.method === "eth_accounts" ? [BOOK.reseller] : request(args as never))) as typeof wallet.request;
      fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
      expect(await screen.findByTestId("creator-sale-end-error")).toHaveTextContent("Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.");
      expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
      expect(failureProperties(vi.mocked(reportShopFailure).mock.calls[0]![0])).toMatchObject({ flow: "end_sale", reason: "account_changed" });
    });

    it("sends the cancellation while the creator stays on the confirmation", async () => {
      const { wallet, release } = await confirmWithAPausedWallet();
      await act(async () => {
        release();
        await new Promise((r) => setTimeout(r, 20));
      });
      await waitFor(() => expect(wallet.sent).toHaveLength(1));
    });

    it.each(["another row's confirmation", "another page", "the discount ending elsewhere"])("sends nothing once its confirmation gives way to %s", async (why) => {
      const wallet = fakeWallet();
      const template = runningSale(wallet.address);
      const rows = Array.from({ length: 6 }, (_, i) => ({ ...template, id: `audit-${i}`, createdAt: template.createdAt - i }));
      const view = mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: rows } }) }]) });
      fireEvent.click((await screen.findAllByTestId("creator-sale-end"))[0]!);
      const first = screen.getByTestId("creator-sale-end-confirm");
      const request = wallet.request.bind(wallet);
      let release!: () => void;
      let paused = false;
      const held = new Promise<void>((resolve) => (release = resolve));
      wallet.request = (async (args: { method: string }) => {
        if (args.method === "eth_chainId" && !paused) {
          paused = true;
          await held;
        }
        return request(args as never);
      }) as typeof wallet.request;
      fireEvent.click(first);
      await waitFor(() => expect(paused).toBe(true));
      if (why === "another row's confirmation") fireEvent.click(screen.getAllByTestId("creator-sale-end")[0]!);
      if (why === "another page") fireEvent.click(within(document.querySelector(".store-pager-discounts")!).getByRole("button", { name: "2" }));
      if (why === "the discount ending elsewhere")
        act(() => view.client.setQueryData(["creator-sales", wallet.address.toLowerCase()], rows.map((r, i) => (i === 0 ? { ...r, status: "cancelled" } : r))));
      await waitFor(() => expect(first.isConnected).toBe(false));
      await act(async () => {
        release();
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(wallet.sent).toHaveLength(0);
    });

    describe("once it ended, while the server still has it running", () => {
      const KEPT = "dcl-shop-ended-discounts:v1";
      const open = (wallet: ReturnType<typeof fakeWallet>, status = "active", signer = wallet.address) =>
        mountShop({ path: "/shop/my-store?tab=discounts", who: "web3", wallet, routes: storeRoutes([{ method: "GET", path: /^\/v1\/coupons$/, reply: () => ({ body: { data: [{ ...runningSale(signer), status }] } }) }]) });
      const end = async () => {
        fireEvent.click(await screen.findByTestId("creator-sale-end"));
        fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
        await waitFor(() => expect(screen.getByTestId("creator-sale")).toHaveAttribute("data-status", "cancelled"));
      };
      /** What a reload leaves: the browser's storage, and none of the page's memory. */
      const reload = () => {
        const kept = sessionStorage.getItem(KEPT);
        resetConfirmedForTests();
        if (kept !== null) sessionStorage.setItem(KEPT, kept);
      };

      it("still says it ended early after a reload, with nothing to end again", async () => {
        const wallet = fakeWallet();
        const view = open(wallet);
        await end();
        view.unmount();
        reload();
        open(wallet);
        expect(await screen.findByTestId("creator-sale")).toHaveTextContent("Ended early");
        expect(screen.queryByTestId("creator-sale-end")).toBeNull();
        expect(wallet.sent).toHaveLength(1);
        // Only what it takes to say so: no signature.
        expect(Object.keys(JSON.parse(sessionStorage.getItem(KEPT)!)[0]).sort()).toEqual(["account", "at", "id"]);
        act(() => purchasesChangeHands(null, wallet.address));
        expect(sessionStorage.getItem(KEPT)).toBeNull();
      });

      it("doesn't count it as running in the store's overview", async () => {
        open(fakeWallet());
        await screen.findByTestId("creator-sale");
        expect(screen.getByTestId("store-tab-discounts")).toHaveTextContent("1");
        await end();
        expect(screen.getByTestId("store-tab-discounts")).not.toHaveTextContent("1");
      });

      it("leaves another end of it for the server to tell", async () => {
        const wallet = fakeWallet();
        const view = open(wallet);
        await end();
        view.unmount();
        reload();
        open(wallet, "exhausted");
        expect(await screen.findByTestId("creator-sale")).toHaveAttribute("data-status", "exhausted");
      });

      it("forgets it after a day, and what isn't a record", async () => {
        const wallet = fakeWallet();
        sessionStorage.setItem(KEPT, JSON.stringify([null, { id: "audit" }, { account: wallet.address.toLowerCase(), id: "audit", at: Date.now() - 25 * 3_600_000 }]));
        open(wallet);
        expect(await screen.findByTestId("creator-sale")).toHaveAttribute("data-status", "active");
      });

      it("keeps nothing of one the chain didn't end", async () => {
        const wallet = fakeWallet();
        const request = wallet.request.bind(wallet);
        wallet.request = (async (args: { method: string }) => (args.method === "eth_sendTransaction" ? Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })) : request(args as never))) as typeof wallet.request;
        open(wallet);
        fireEvent.click(await screen.findByTestId("creator-sale-end"));
        fireEvent.click(screen.getByTestId("creator-sale-end-confirm"));
        await screen.findByTestId("creator-sale-end-error");
        expect(sessionStorage.getItem(KEPT)).toBeNull();
      });
    });

    it("sends nothing once the creator has left for another tab", async () => {
      const { wallet, release } = await confirmWithAPausedWallet();
      fireEvent.click(screen.getByTestId("store-tab-overview"));
      await waitFor(() => expect(screen.queryByTestId("creator-sale-end-confirm")).toBeNull());
      await act(async () => {
        release();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(wallet.sent).toHaveLength(0);
    });
  });

  it("starts the royalties of a shorter period on its first page", async () => {
    const calls: [number, number][] = [];
    mountShop({
      path: "/shop/my-store?tab=audience",
      who: "web3",
      routes: storeRoutes([
        {
          method: "GET",
          path: /^\/v1\/sales\/royalties$/,
          reply: ({ url }) => {
            const skip = Number(url.searchParams.get("skip"));
            const days = Math.round((Number(url.searchParams.get("to")) - Number(url.searchParams.get("from"))) / 86_400_000);
            calls.push([days, skip]);
            const total = days === 7 ? 1 : 6;
            const data = Array.from({ length: Math.max(0, Math.min(5, total - skip)) }, (_, i) => ({ id: String(skip + i), timestamp: Date.now(), contractAddress: BOOK.collection, itemId: "7", tokenId: "1", priceWei: MANA(1), royaltyWei: "0", collector: null, buyer: BOOK.reseller, seller: BOOK.creator }));
            return { body: { data, total, royaltiesWei: "0" } };
          },
        },
      ]),
    });
    fireEvent.click(await screen.findByTestId("store-royalties-open"));
    await waitFor(() => expect(screen.getAllByTestId("store-royalty")).toHaveLength(5));
    fireEvent.click(within(document.querySelector(".store-pager-royalties")!).getByRole("button", { name: "2" }));
    await waitFor(() => expect(screen.getAllByTestId("store-royalty")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Last 30 days" }));
    const picker = await screen.findByRole("dialog", { name: "Last 30 days" });
    fireEvent.click(within(picker).getByRole("button", { name: "Last 7 days" }));
    fireEvent.click(within(picker).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calls.some(([days]) => days === 7)).toBe(true));
    expect(calls.at(-1)).toEqual([7, 0]);
    expect(await screen.findAllByTestId("store-royalty")).toHaveLength(1);
  });

  it("an old cancel link naming only the order opens that listing's cancellation, or says it is no longer open", async () => {
    const wallet = fakeWallet();
    const order = { id: "o-12", marketplaceAddress: MARKET, contractAddress: BOOK.collection, tokenId: "105312", owner: wallet.address, buyer: null, price: MANA(3), status: "open", expiresAt: 0, createdAt: 0, updatedAt: 0, network: "MATIC", chainId: 137, issuedId: null, tradeId: "t-1" };
    const { PENDING } = await import("@/features/shop/market/testing");
    const view = mountShop({
      path: "/shop/my-store?order=o-12",
      who: "web3",
      wallet,
      routes: [{ method: "GET", path: /^\/v1\/orders$/, reply: ({ url }) => ({ body: { data: url.searchParams.get("owner") === wallet.address ? [order] : [], total: 1 } }) }, { method: "GET", path: /./, reply: PENDING }],
    });
    expect(await screen.findByText("Loading the item…")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-order-from-link")).toBeNull();
    view.unmount();
    mountShop({ path: "/shop/my-store?order=o-99", who: "web3", wallet, routes: [{ method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order], total: 1 } }) }, { method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("shop-order-from-link")).toHaveTextContent("The listing from your link is no longer open");
  });

  it("an old cancel link asks again when the server is too busy, and for nothing more once the page is left", async () => {
    const wallet = fakeWallet();
    const { PENDING } = await import("@/features/shop/market/testing");
    let busy = true;
    const other = { id: "o-1", marketplaceAddress: MARKET, contractAddress: BOOK.collection, tokenId: "1", owner: wallet.address, buyer: null, price: MANA(3), status: "open", expiresAt: 0, createdAt: 0, updatedAt: 0, network: "MATIC", chainId: 137, issuedId: null, tradeId: "t-1" };
    const skips: (string | null)[] = [];
    let answer = () => {};
    const view = mountShop({
      path: "/shop/my-store?order=o-250",
      who: "web3",
      wallet,
      routes: [
        {
          method: "GET",
          path: /^\/v1\/orders$/,
          reply: async ({ url }) => {
            if (!url.searchParams.has("skip")) return { body: { data: [], total: 0 } };
            skips.push(url.searchParams.get("skip"));
            if (busy) return (busy = false), { status: 503, body: { error: "busy" } };
            await new Promise<void>((resolve) => (answer = resolve));
            return { body: { data: Array.from({ length: 100 }, () => other), total: 300 } };
          },
        },
        { method: "GET", path: /./, reply: PENDING },
      ],
    });
    await waitFor(() => expect(skips).toEqual(["0", "0"]), { timeout: 3000 });
    expect(screen.getByTestId("shop-order-from-link")).toHaveTextContent("Opening the listing from your link…");
    view.unmount();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(skips).toEqual(["0", "0"]);
  });

  it("without the Marketplace an old cancel link opens nothing and says why, and the public store is not linked", async () => {
    const { PENDING } = await import("@/features/shop/market/testing");
    const view = mountShop({ path: "/shop/my-store?order=o-12", who: "web3", marketplace: false, routes: [{ method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("shop-order-from-link")).toHaveTextContent("Resale listings can't be managed in the Shop right now.");
    expect(view.shop.requests.some((r) => r.url.pathname.endsWith("/v1/orders"))).toBe(false);
    expect(screen.queryByText("View your public store")).toBeNull();
  });

  it("a web2 account holding no MANA still links its public store: account pages are anyone's", async () => {
    onTestFinished(marketplaceOn());
    await renderAlone(
      <ShopManaHeldContext.Provider value={false}>
        <MyStoreView address={BOOK.creator} />
      </ShopManaHeldContext.Provider>,
      "web2",
    );
    expect(await screen.findByRole("link", { name: "View your public store" })).toBeInTheDocument();
  });

  it("signed out: the gate; a store dashboard narrowed to other addresses sends the visitor to the overview", async () => {
    const view = mountShop({ path: "/shop/my-store", who: "signedOut" });
    expect(await screen.findByTestId("shop-signin-gate")).toHaveTextContent("Sign in to view your store");
    view.unmount();
    setShopCapabilities({ myStoreOnly: [BOOK.creator] });
    const { PENDING } = await import("@/features/shop/market/testing");
    mountShop({ path: "/shop/my-store", who: "web3", routes: [{ method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("overview")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-signin-gate")).toBeNull();
  });

  it("with decentraland.org's rollout off, as in production, sends even its creator to the overview, as upstream", async () => {
    primeRemoteFlags({});
    const { PENDING } = await import("@/features/shop/market/testing");
    mountShop({ path: "/shop/my-store", who: "web3", routes: [{ method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("overview")).toBeInTheDocument();
    expect(screen.queryByTestId("store-tile-sold")).toBeNull();
  });

  it("a rollout naming accounts opens the dashboard to them alone, whatever their address's case", async () => {
    const { PENDING } = await import("@/features/shop/market/testing");
    const wallet = fakeWallet();
    primeRemoteFlags({ [MY_STORE_FLAG]: true }, { [MY_STORE_FLAG]: `0x${"1".repeat(40)},\n${wallet.address.toUpperCase().replace("0X", "0x")}` });
    const allowed = mountShop({ path: "/shop/my-store", who: "web3", wallet, routes: storeRoutes([]) });
    expect(await screen.findByTestId("store-tile-sold")).toBeInTheDocument();
    allowed.unmount();
    primeRemoteFlags({ [MY_STORE_FLAG]: true }, { [MY_STORE_FLAG]: `0x${"1".repeat(40)}` });
    mountShop({ path: "/shop/my-store", who: "web3", wallet, routes: [{ method: "GET", path: /./, reply: PENDING }] });
    expect(await screen.findByTestId("overview")).toBeInTheDocument();
  });

  it("a host's declared switch stands for the rollout, without the file's list", async () => {
    primeRemoteFlags({}, { [MY_STORE_FLAG]: `0x${"1".repeat(40)}` });
    window.__SHOP_FLAGS__ = { myStore: true };
    onTestFinished(() => {
      delete window.__SHOP_FLAGS__;
    });
    mountShop({ path: "/shop/my-store", who: "web3", routes: storeRoutes([]) });
    expect(await screen.findByTestId("store-tile-sold")).toBeInTheDocument();
  });
});

async function renderAlone(node: React.ReactNode, who: "web2" | "web3" = "web3") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <StoryShell who={who}>{node}</StoryShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await act(async () => {});
  return view;
}

it("names an item's price in Credits in its collection's row", async () => {
  const item = { key: "k", itemId: "7", name: "Neon Jacket", thumbnail: "", rarity: "epic", left: 1, minted: 1, sold: 1, state: "discounted", priceCredits: 1250, manaWei: null };
  await renderAlone(<CollectionsTable stats={{ collections: [{ contractAddress: BOOK.collection, collectionId: "c", name: "Neon Nights", items: [item], listed: 1, sold: 1, earningsWei: 0n, claimed: 1, runTotal: 2 }] } as never} catalogue={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "Neon Nights" }));
  expect(screen.getByTestId("store-item-state")).toHaveTextContent(/^On sale for 1,250 Credits ·/);
});

const publishable: PublishableItem = {
  id: "i8",
  collectionId: "col-1",
  collectionName: "Neon Nights",
  contractAddress: BOOK.collection,
  blockchainItemId: "8",
  name: "Cyber Boots",
  category: "feet",
  rarity: "epic",
  thumbnail: "",
  type: "wearable",
  isPublished: true,
  isApproved: true,
  totalSupply: 10,
  maxSupply: 1000,
  remainingSupply: 3,
  minters: [],
};

describe("Store tiles", () => {
  it("say how sales and earnings moved against the period before", () => {
    const stats = { collections: [], sold: 12, mints: 10, resales: 2, earningsWei: 30n * 10n ** 18n, partial: false, listed: 3, classic: 1, neverListed: 0, soldOut: 0, royalties: null } as unknown as StoreStats;
    render(<StoreTiles period="7d" stats={stats} trend={{ sold: { current: 12, previous: 8, pct: 50 }, earnings: { current: 30, previous: 0, pct: null }, collectors: { total: 4, repeat: 1, repeatPct: 25, top: [], topSharePct: 0 }, buyers: [], quietDays: null, royalties: null }} />);
    expect(within(screen.getByTestId("store-tile-sold")).getByTestId("store-delta")).toHaveAccessibleName("Up 50% vs the 7 days before");
    expect(within(screen.getByTestId("store-tile-earnings")).getByTestId("store-delta")).toHaveTextContent("new");
    // The totals add up what was paid on both networks.
    for (const mark of document.querySelectorAll("[data-network]")) expect(mark).toHaveAttribute("data-network", "ethereum");
    expect(document.querySelectorAll("[data-network]").length).toBeGreaterThan(0);
  });

  it("name no network on the marks of their totals, which add up both", async () => {
    const stats = { collections: [], sold: 12, mints: 10, resales: 2, earningsWei: 30n * 10n ** 18n, partial: false, listed: 3, classic: 1, neverListed: 0, soldOut: 0, royalties: { resales: 2, volumeWei: 7n * 10n ** 18n, paidWei: null } } as unknown as StoreStats;
    const trend = { sold: { current: 12, previous: 8, pct: 50 }, earnings: { current: 30, previous: 0, pct: null }, collectors: { total: 4, repeat: 1, repeatPct: 25, top: [], topSharePct: 0 }, buyers: [], quietDays: null, royalties: null };
    render(
      <CurrencyTips chains={{ ethereum: 1, polygon: 137 }}>
        <ManaAmount wei={10n ** 18n} network="ethereum" />
        <StoreTiles period="7d" stats={stats} trend={trend} />
      </CurrencyTips>,
    );
    const user = userEvent.setup();
    const tips: (string | null)[] = [];
    for (const mark of document.querySelectorAll("[data-network] svg, .mk-stat__foot svg")) {
      await user.hover(mark);
      tips.push(screen.queryByRole("tooltip")?.textContent ?? null);
      await user.unhover(mark);
    }
    expect(tips).toEqual(["MANA on Ethereum", null, null, null]);
  });
});

describe("Discounts, issuance and the listing import", () => {
  it("the discount form takes a preset or a typed percentage, refuses one out of range, and runs for the chosen days and units", async () => {
    const now = () => Date.UTC(2026, 0, 1, 12);
    await renderAlone(
      <SellerDiscountModal
        collection={{ contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 10, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 10, state: "discounted", remainingSupply: 1 }] }}
        onClose={() => {}}
        now={now}
      />,
    );
    const percentage = screen.getByLabelText("Discount percentage");
    expect(screen.getByRole("button", { name: "20%" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "50%" }));
    expect(screen.getByRole("button", { name: "50%" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "20%" })).toHaveAttribute("aria-pressed", "false");
    expect(percentage).toHaveValue(50);
    fireEvent.change(percentage, { target: { value: "95" } });
    expect(screen.getByText("A discount is between 5% and 70%.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review" })).toBeDisabled();
    fireEvent.change(percentage, { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("Runs for"), { target: { value: "14" } });
    fireEvent.change(screen.getByLabelText("Units at the discounted price (optional)"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText(`30% off, starts now, ends ${new Date(now() + 14 * 86_400_000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}, for 5 units`)).toBeInTheDocument();
  });

  it("publishes the end date the review showed, however long the review stays open", async () => {
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    const shop = fakeShop([{ method: "POST", path: /^\/v1\/coupons$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "sale-1" } } }) }]);
    setShopClient(shop.client);
    const opened = Date.now();
    let clock = opened;
    let rerender: () => void = () => {};
    function Ticking() {
      const [, setTick] = useState(0);
      rerender = () => setTick((n) => n + 1);
      return (
        <SellerDiscountModal
          collection={{ contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 10, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 10, state: "discounted", remainingSupply: 1 }] }}
          onClose={() => {}}
          now={() => clock}
        />
      );
    }
    try {
      await renderAlone(<Ticking />);
      fireEvent.click(screen.getByRole("button", { name: "Review" }));
      const shown = new Date(opened + 7 * 86_400_000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
      expect(screen.getByText(`20% off, starts now, ends ${shown}`)).toBeInTheDocument();
      // The review stays open an hour, re-rendering on the way.
      clock = opened + 3_600_000;
      act(() => rerender());
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
      expect(await screen.findByTestId("shop-sale-started")).toBeInTheDocument();
      const posted = shop.requests.find((r) => r.method === "POST" && r.url.pathname.endsWith("/v1/coupons"));
      expect(Number((posted!.body as { checks: { expiration: unknown } }).checks.expiration)).toBe(opened + 7 * 86_400_000);
    } finally {
      setShopClient(null);
    }
  });

  it("recent sales name each buyer by their profile, and by their address without one", async () => {
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    const named = `0x${"ad".repeat(20)}`;
    const unnamed = `0x${"be".repeat(20)}`;
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/sales$/, reply: () => ({ body: { data: [sale({ id: "s1", buyer: named }), sale({ id: "s2", buyer: unnamed })], total: 2 } }) }]).client);
    onTestFinished(() => setShopClient(null));
    const before = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      String(url).includes("/profiles") ? new Response(JSON.stringify([{ avatars: [{ ethAddress: named, userId: named, name: "Ada", hasClaimedName: true, avatar: {} }] }])) : before(url, init)) as typeof fetch;
    await renderAlone(<SalesHistory address={BOOK.creator} />);
    expect(await screen.findByRole("link", { name: "Ada" })).toHaveAttribute("href", `/shop/accounts/${named}`);
    expect(screen.getByRole("link", { name: "0xbebe…bebe" })).toHaveAttribute("href", `/shop/accounts/${unnamed}`);
  });

  it("putting an item on sale takes whole credits, says why a price is refused, and describes the price", async () => {
    await renderAlone(<PrimaryListModal item={publishable} onClose={() => {}} />);
    const price = await screen.findByLabelText("Price");
    expect(price).toHaveAccessibleDescription(expect.stringContaining("Priced in whole Credits (1 Credit = $0.10)"));
    fireEvent.change(price, { target: { value: "2.5" } });
    expect(price).toBeInvalid();
    expect(screen.getByText("Enter a whole number of Credits.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Put on sale" })).toBeDisabled();
    fireEvent.change(price, { target: { value: "25" } });
    expect(price).toBeValid();
    expect(price).toHaveAccessibleDescription(expect.stringContaining("(1 Credit = $0.10): $2.50."));
    expect(await screen.findByRole("button", { name: "Put on sale" })).toBeEnabled();
    // The item as the Shop shows it, and a collection that already lets the Shop mint it: one confirmation.
    expect(screen.getByRole("dialog", { name: "Publish “Cyber Boots”" })).toHaveTextContent("From your collection “Neon Nights” · 3 available");
    expect(screen.getByText("This collection is ready — publishing is a single confirmation.")).toBeInTheDocument();
  });

  it("reads the collection again when its first read fails, and promises nothing meanwhile", async () => {
    let fails = true;
    restoreChain?.();
    restoreChain = fakeChain({
      contracts: {
        [BOOK.collection]: {
          abi: COLLECTION_V2_ABI,
          answer: (fn) => {
            if (fn !== "globalMinters") return 0n;
            if (fails) throw new Error("rpc down");
            return true;
          },
        },
      },
    });
    await renderAlone(<PrimaryListModal item={publishable} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn’t check whether this collection is ready to sell. Try again.");
    expect(screen.queryByRole("button", { name: "Enable & put on sale" })).toBeNull();
    expect(screen.queryByText(/First time selling/)).toBeNull();
    fails = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("This collection is ready — publishing is a single confirmation.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Put on sale" })).toBeInTheDocument();
  });

  it("knows the collection is ready once its approval went through, even when the listing's signature is then declined", async () => {
    restoreChain?.();
    restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? false : 0n) } } });
    const wallet = fakeWallet();
    const declined = Object.assign(new Error("User rejected"), { code: 4001 });
    const provider = {
      request: (args: { method: string; params?: unknown[] }) =>
        args.method === "eth_signTypedData_v4" && String(args.params?.[1]).includes('"primaryType":"Trade"') ? Promise.reject(declined) : wallet.request(args as never),
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet} host={{ provider: () => provider as never }}>
            <PrimaryListModal item={publishable} onClose={() => {}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
    fireEvent.click(await screen.findByRole("button", { name: "Enable & put on sale" }));
    expect(await screen.findByText("This collection is ready — publishing is a single confirmation.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Put on sale" })).toBeInTheDocument();
  });

  it("publishes nothing on Enter or a submit while the collection is unread, and only on a press once it is read", async () => {
    let fails = true;
    restoreChain?.();
    restoreChain = fakeChain({
      contracts: {
        [BOOK.collection]: {
          abi: COLLECTION_V2_ABI,
          answer: (fn) => {
            if (fn !== "globalMinters") return 0n;
            if (fails) throw new Error("rpc down");
            return false;
          },
        },
      },
    });
    const wallet = fakeWallet();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet}>
            <PrimaryListModal item={publishable} onClose={() => {}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn’t check whether this collection is ready to sell. Try again.");
    // The chain answers again, with the approval missing, but the dialog hasn't read it yet.
    fails = false;
    const price = screen.getByLabelText("Price");
    fireEvent.change(price, { target: { value: "15" } });
    fireEvent.keyDown(price, { key: "Enter", code: "Enter" });
    fireEvent.submit(price.closest("form")!);
    await act(async () => {});
    expect(wallet.signed).toHaveLength(0);
    expect(wallet.sent).toHaveLength(0);
    // Read again: a missing approval is shown, and asked for only on its own press.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Enable & put on sale" })).toBeEnabled();
    expect(wallet.signed).toHaveLength(0);
  });

  it("asks for no approval on a press that showed the collection ready, shows the approval instead, and asks for it only on its own press", async () => {
    let ready = true;
    restoreChain?.();
    restoreChain = fakeChain({
      contracts: {
        [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? ready : 0n) },
        [latestOffChainMarketplace(CHAIN.POLYGON).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      },
    });
    const wallet = fakeWallet();
    const declined = Object.assign(new Error("User rejected"), { code: 4001 });
    const asked: string[] = [];
    const provider = {
      request: (args: { method: string; params?: unknown[] }) => {
        if (args.method === "eth_signTypedData_v4") asked.push(String(JSON.parse(String(args.params?.[1])).primaryType));
        return args.method === "eth_signTypedData_v4" && String(args.params?.[1]).includes('"primaryType":"Trade"') ? Promise.reject(declined) : wallet.request(args as never);
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet} host={{ provider: () => provider as never }}>
            <PrimaryListModal item={publishable} onClose={() => {}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("This collection is ready — publishing is a single confirmation.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Price"), { target: { value: "15" } });
    // The approval goes away between what the dialog showed and the press.
    ready = false;
    fireEvent.click(screen.getByRole("button", { name: "Put on sale" }));
    expect(await screen.findByRole("button", { name: "Enable & put on sale" })).toBeEnabled();
    expect(screen.getByText(/^First time selling from “Neon Nights”\? It needs a one-time approval/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(asked).toEqual([]);
    expect(wallet.sent).toHaveLength(0);
    // Its own press: the approval, then the listing.
    fireEvent.click(screen.getByRole("button", { name: "Enable & put on sale" }));
    await waitFor(() => expect(asked).toEqual(["MetaTransaction", "Trade"]));
  });

  it("asks for the listing alone when the collection is still ready at the press", async () => {
    restoreChain?.();
    restoreChain = fakeChain({
      contracts: {
        [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? true : 0n) },
        [latestOffChainMarketplace(CHAIN.POLYGON).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      },
    });
    const wallet = fakeWallet();
    const declined = Object.assign(new Error("User rejected"), { code: 4001 });
    const asked: string[] = [];
    const provider = {
      request: (args: { method: string; params?: unknown[] }) => {
        if (args.method === "eth_signTypedData_v4") asked.push(String(JSON.parse(String(args.params?.[1])).primaryType));
        return args.method === "eth_signTypedData_v4" && String(args.params?.[1]).includes('"primaryType":"Trade"') ? Promise.reject(declined) : wallet.request(args as never);
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet} host={{ provider: () => provider as never }}>
            <PrimaryListModal item={publishable} onClose={() => {}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
    fireEvent.click(await screen.findByRole("button", { name: "Put on sale" }));
    await waitFor(() => expect(asked).toEqual(["Trade"]));
  });

  it("keeps the collection ready when a read that started before its approval answers after it", async () => {
    restoreChain?.();
    restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? false : 0n) } } });
    const wallet = fakeWallet();
    const declined = Object.assign(new Error("User rejected"), { code: 4001 });
    const provider = {
      request: (args: { method: string; params?: unknown[] }) =>
        args.method === "eth_signTypedData_v4" && String(args.params?.[1]).includes('"primaryType":"Trade"') ? Promise.reject(declined) : wallet.request(args as never),
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet} host={{ provider: () => provider as never }}>
            <PrimaryListModal item={publishable} onClose={() => {}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
    const enable = await screen.findByRole("button", { name: "Enable & put on sale" });
    // A read of the collection that is still on its way when the approval goes through, and says "not yet".
    const [query] = client.getQueryCache().findAll({ queryKey: ["marketplace-minter"] });
    let answerOld: (ready: boolean) => void = () => {};
    const old = client.fetchQuery({ queryKey: query!.queryKey, queryFn: () => new Promise<boolean>((resolve) => (answerOld = resolve)) }).catch(() => undefined);
    fireEvent.click(enable);
    expect(await screen.findByText("This collection is ready — publishing is a single confirmation.")).toBeInTheDocument();
    answerOld(false);
    await act(() => old);
    // What the dialog reads: the approval, not the older answer.
    expect(client.getQueryData(query!.queryKey)).toBe(true);
    expect(screen.getByRole("button", { name: "Put on sale" })).toBeInTheDocument();
  });

  it("says the first listing of a collection takes a one-time approval, and names the button for it", async () => {
    restoreChain?.();
    restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? false : 0n) } } });
    await renderAlone(<PrimaryListModal item={publishable} onClose={() => {}} />);
    expect(await screen.findByRole("button", { name: "Enable & put on sale" })).toBeInTheDocument();
    expect(screen.getByText(/^First time selling from “Neon Nights”\? It needs a one-time approval, then you’ll confirm the listing/)).toBeInTheDocument();
  });

  it("previews a discount in whole credits and refuses to publish on a node without its coupons index", async () => {
    vi.mocked(reportShopFailure).mockClear();
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    setShopClient(fakeShop([{ method: "POST", path: /^\/v1\/coupons$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "x", source: "coupons" } }) }]).client);
    try {
      expect(salePrice(10, 20)).toBe(8);
      expect(salePrice(1, 20)).toBe(1);
      await renderAlone(
        <SellerDiscountModal
          collection={{ contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 1, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 1, state: "discounted", remainingSupply: 1 }] }}
          onClose={() => {}}
        />,
      );
      expect(screen.getByTestId("shop-sale-preview")).toHaveTextContent(/^An item priced \d+ Credits? would still sell for the same price/);
      fireEvent.click(screen.getByRole("button", { name: "50%" }));
      fireEvent.click(screen.getByRole("button", { name: "Review" }));
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Discounts are not available right now. Nothing was published.");
      // Reported as the outage it was, not as an unknown failure.
      await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
      expect(failureProperties(vi.mocked(reportShopFailure).mock.calls[0]![0])).toMatchObject({ flow: "creator_discount", reason: "service_unavailable", error_code: "503" });
    } finally {
      setShopClient(null);
    }
  });

  it("signs and publishes a discount on the Shop's settlement chain, not always Polygon", async () => {
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    const shop = fakeShop([{ method: "POST", path: /^\/v1\/coupons$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "x", source: "coupons" } }) }]);
    setShopClient(shop.client);
    const win = window as Window & { __SHOP_CHAIN__?: { settlementChainId?: number } };
    win.__SHOP_CHAIN__ = { settlementChainId: 80002 };
    try {
      await renderAlone(
        <SellerDiscountModal
          collection={{ contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 10, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 10, state: "discounted", remainingSupply: 1 }] }}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Review" }));
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Discounts are not available right now. Nothing was published.");
      const posted = shop.requests.find((r) => r.method === "POST" && r.url.pathname.endsWith("/v1/coupons"));
      expect(posted?.body).toMatchObject({ chainId: 80002, network: "MATIC" });
    } finally {
      delete win.__SHOP_CHAIN__;
      setShopClient(null);
    }
  });

  describe("a discount's review belongs to its collection", () => {
    const BETA = "0x" + "c".repeat(40);
    const sale = (contractAddress: string, name: string): SaleableCollection =>
      ({ contractAddress, name, listedCount: 1, examplePriceCredits: 10, items: [{ key: name, name: "x", thumbnail: "", priceCredits: 10, state: "discounted", remainingSupply: 1 }] }) as SaleableCollection;
    const alpha = sale(BOOK.collection, "Alpha");
    const beta = sale(BETA, "Beta");
    let pick: (collection: SaleableCollection | null) => void = () => {};
    function Switchable({ initial }: { initial: SaleableCollection }) {
      const [collection, setCollection] = useState<SaleableCollection | null>(initial);
      pick = setCollection;
      return <SellerDiscountModal collection={collection} onClose={() => {}} />;
    }
    const review = () => {
      fireEvent.click(screen.getByRole("button", { name: "50%" }));
      fireEvent.click(screen.getByRole("button", { name: "Review" }));
      expect(screen.getByRole("dialog", { name: "Review your discount" })).toBeInTheDocument();
    };

    it("sends the creator back to the form when the collection changes during the review", async () => {
      const { setShopClient } = await import("@shop/api/document-client");
      const { fakeShop } = await import("@/features/shop/market/testing");
      const shop = fakeShop([]);
      setShopClient(shop.client);
      try {
        await renderAlone(<Switchable initial={alpha} />);
        review();
        act(() => pick(beta));
        expect(screen.getByRole("dialog", { name: "Create a discount" })).toHaveTextContent("Beta");
        expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
        expect(screen.getByLabelText("Discount percentage")).toHaveValue(50);
        expect(shop.requests.some((r) => r.url.pathname.endsWith("/v1/coupons"))).toBe(false);
      } finally {
        setShopClient(null);
      }
    });

    it("does not revive a review when the collection goes and comes back", async () => {
      await renderAlone(<Switchable initial={alpha} />);
      review();
      act(() => pick(null));
      expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
      act(() => pick(alpha));
      expect(screen.getByRole("dialog", { name: "Create a discount" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    });

    it("publishes and reports the reviewed collection when the page swaps it while the discount is being published", async () => {
      const { setShopClient } = await import("@shop/api/document-client");
      const { fakeShop } = await import("@/features/shop/market/testing");
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const shop = fakeShop([
        { method: "POST", path: /^\/v1\/coupons$/, reply: async ({ body }) => (await held, { status: 201, body: { ok: true, data: { ...(body as object), id: "sale-1" } } }) },
      ]);
      setShopClient(shop.client);
      try {
        await renderAlone(<Switchable initial={alpha} />);
        review();
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
        await waitFor(() => expect(shop.requests.some((r) => r.url.pathname.endsWith("/v1/coupons"))).toBe(true));
        act(() => pick(beta));
        // Still A's terms while A is being published.
        expect(screen.getByRole("dialog", { name: "Review your discount" })).toHaveTextContent("Alpha");
        expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
        await act(async () => release());
        expect(await screen.findByTestId("shop-sale-started")).toHaveTextContent("50% off “Alpha”");
        const posted = shop.requests.filter((r) => r.url.pathname.endsWith("/v1/coupons"));
        expect(posted).toHaveLength(1);
        expect(JSON.stringify(posted[0]!.body).toLowerCase()).toContain(BOOK.collection.toLowerCase());
        expect(JSON.stringify(posted[0]!.body).toLowerCase()).not.toContain(BETA);
      } finally {
        setShopClient(null);
      }
    });

    it("keeps a publish that fails after the page swapped the collection on screen, with its error, until Back", async () => {
      const { setShopClient } = await import("@shop/api/document-client");
      const { fakeShop } = await import("@/features/shop/market/testing");
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      setShopClient(
        fakeShop([{ method: "POST", path: /^\/v1\/coupons$/, reply: async () => (await held, { status: 503, body: { error: "Service Unavailable", message: "x", source: "coupons" } }) }]).client,
      );
      try {
        await renderAlone(<Switchable initial={alpha} />);
        review();
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
        await waitFor(() => expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled());
        act(() => pick(beta));
        await act(async () => release());
        expect(await screen.findByRole("alert")).toHaveTextContent("Discounts are not available right now. Nothing was published.");
        expect(screen.getByRole("dialog", { name: "Review your discount" })).toHaveTextContent("Alpha");
        expect(screen.getByRole("button", { name: "Start" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Back" }));
        expect(screen.getByRole("dialog", { name: "Create a discount" })).toHaveTextContent("Beta");
        expect(screen.queryByRole("alert")).toBeNull();
      } finally {
        setShopClient(null);
      }
    });

    it("drops the previous collection's failure when the creator moves on to another", async () => {
      const { setShopClient } = await import("@shop/api/document-client");
      const { fakeShop } = await import("@/features/shop/market/testing");
      setShopClient(fakeShop([{ method: "POST", path: /^\/v1\/coupons$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "x", source: "coupons" } }) }]).client);
      try {
        await renderAlone(<Switchable initial={alpha} />);
        review();
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Discounts are not available right now. Nothing was published.");
        act(() => pick(beta));
        expect(screen.queryByText(/Discounts are not available right now/)).toBeNull();
        // And it does not come back with the collection.
        act(() => pick(alpha));
        expect(screen.queryByText(/Discounts are not available right now/)).toBeNull();
      } finally {
        setShopClient(null);
      }
    });
  });

  it("the discount dialog offers nothing to review until a collection is chosen", async () => {
    const onClose = vi.fn();
    await renderAlone(<SellerDiscountModal collection={null} picker={<p>Pick a collection</p>} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Create a discount" });
    expect(within(dialog).getByText("Pick a collection")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Discount percentage")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Review" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("the issue dialog adds and removes recipients and closes on Cancel", async () => {
    const onClose = vi.fn();
    await renderAlone(<IssueModal item={publishable} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Issue copies" });
    expect(within(dialog).getByText("“Cyber Boots” · 3 left to issue")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add recipient" }));
    expect(within(dialog).getAllByRole("group", { name: /^Recipient/ })).toHaveLength(2);
    expect(within(dialog).getByRole("button", { name: "Issue" })).toBeDisabled();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Remove recipient" })[1]!);
    expect(within(dialog).getAllByRole("group", { name: /^Recipient/ })).toHaveLength(1);
    // The action sits in the dialog's footer, outside the form, and still submits it.
    const issue = within(dialog).getByRole("button", { name: "Issue" }) as HTMLButtonElement;
    expect(issue.form).toBe(within(dialog).getByRole("form", { name: "Issue copies of Cyber Boots" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe("when the signer moves to another account and the page isn't told", () => {
    const ANOTHER_ACCOUNT = "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.";
    const collection = { contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 10, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 10, state: "discounted" as const, remainingSupply: 1 }] };
    let moved = false;
    beforeEach(() => void (moved = false));
    const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
    /** The press that writes, with the signer already on the other account. */
    const confirm = async (name: string) => {
      const button = await screen.findByRole("button", { name });
      moved = true;
      fireEvent.click(button);
    };
    const sell = async (button: string) => {
      fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
      await confirm(button);
    };
    const issue = async () => {
      fireEvent.change(screen.getByPlaceholderText("0x…"), { target: { value: BOOK.reseller } });
      await confirm("Issue");
    };
    const discount = async () => {
      await press("Review");
      await confirm("Start");
    };

    it.each<[string, React.ReactNode, () => Promise<void>, "web3" | "managed", string]>([
      ["putting an item on sale", <PrimaryListModal item={publishable} onClose={() => {}} />, () => sell("Put on sale"), "web3", ANOTHER_ACCOUNT],
      ["letting the Shop sell a collection", <PrimaryListModal item={publishable} onClose={() => {}} />, () => sell("Enable & put on sale"), "web3", ANOTHER_ACCOUNT],
      ["starting a discount", <SellerDiscountModal collection={collection} onClose={() => {}} />, discount, "web3", ANOTHER_ACCOUNT],
      ["issuing copies", <IssueModal item={publishable} onClose={() => {}} />, issue, "web3", ANOTHER_ACCOUNT],
      ["issuing copies with an email account", <IssueModal item={publishable} onClose={() => {}} />, issue, "managed", "Your sign-in changed before this was sent, so it wasn't. Try again."],
    ])("%s asks it for nothing, and says so", async (what, dialog, write, walletKind, says) => {
      if (what === "letting the Shop sell a collection") {
        restoreChain?.();
        restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? false : 0n) } } });
      }
      const wallet = fakeWallet();
      const provider = { request: (args: { method: string }) => (moved && args.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : wallet.request(args as never)) };
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <StoryShell who={walletKind === "managed" ? "web2" : "web3"} wallet={wallet} host={{ walletKind, provider: () => provider as never }}>
              {dialog}
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await write();
      expect((await screen.findByText(says)).closest("[role]")).toHaveRole("alert");
      expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
    });

    it.each<["web3" | "managed", string]>([
      ["web3", ANOTHER_ACCOUNT],
      ["managed", "Your sign-in changed before the last step was sent. Try again."],
    ])("says of the listing alone that it wasn't sent once the collection's approval went out, and doesn't ask for that again (%s)", async (walletKind, says) => {
      let ready = false;
      restoreChain?.();
      restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? ready : 0n) } } });
      let relayed = 0;
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith("/v1/transactions")) return before(url, init);
        relayed++;
        ready = moved = true;
        return new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` }));
      }) as typeof fetch;
      const wallet = fakeWallet();
      const provider = { request: (args: { method: string }) => (moved && args.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : wallet.request(args as never)) };
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <StoryShell who={walletKind === "managed" ? "web2" : "web3"} wallet={wallet} host={{ walletKind, provider: () => provider as never }}>
              <PrimaryListModal item={publishable} onClose={() => {}} />
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
      await press("Enable & put on sale");
      expect((await screen.findByText(says)).closest("[role]")).toHaveRole("alert");
      expect([relayed, wallet.signed.length, wallet.sent.length]).toEqual([1, 1, 0]);
      await press("Put on sale");
      await waitFor(() => expect(screen.getByRole("button", { name: "Put on sale" })).toBeEnabled());
      expect(screen.getByRole("alert")).toHaveTextContent(walletKind === "managed" ? "Your sign-in changed before this was sent, so it wasn't. Try again." : ANOTHER_ACCOUNT);
      expect([relayed, wallet.signed.length]).toEqual([1, 1]);
    });
  });

  it("issuing copies checks addresses and the remaining supply before any prompt", async () => {
    await renderAlone(<IssueModal item={publishable} onClose={() => {}} />);
    const address = screen.getByPlaceholderText("0x…");
    fireEvent.change(address, { target: { value: "nope" } });
    expect(screen.getByText("Enter a valid address (0x…).")).toBeInTheDocument();
    expect(address).toBeInvalid();
    fireEvent.change(address, { target: { value: BOOK.reseller } });
    expect(address).toBeValid();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "4" } });
    expect(screen.getByText("You can issue at most 3 more copies of this item.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Issue" })).toBeDisabled();
  });

  describe("when the relay doesn't cover it", () => {
    const HIGH_FEES = "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.";
    const refuse = (body: object, status = 503) => async () => new Response(JSON.stringify({ ok: false, ...body }), { status });
    const busy = refuse({ code: "high_congestion", not_sent: true });
    /** The dialog with a wallet on Ethereum, and what the relay answers it. */
    async function open(node: React.ReactNode, answer: () => Promise<Response>, { minter = true, who = "web3" as "web3" | "web2" } = {}) {
      const wallet = fakeWallet({ chainId: 1 });
      const relay = { posts: 0, took: false };
      restoreChain?.();
      restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "globalMinters" ? minter || wallet.sent.length > 0 || relay.took : 0n) }, [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith("/v1/transactions")) return before(url, init);
        relay.posts++;
        const said = await answer();
        relay.took ||= said.ok;
        return said;
      }) as typeof fetch;
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <StoryShell who={who} wallet={wallet} host={{ walletKind: who === "web2" ? "managed" : "web3", provider: () => wallet as never }}>
              {node}
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return { wallet, relay };
    }
    const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
    const issue = async () => {
      fireEvent.change(screen.getByPlaceholderText("0x…"), { target: { value: BOOK.reseller } });
      await press("Issue");
    };

    it.each<[string, () => Promise<Response>, RegExp]>([
      ["its answer was lost", async () => Promise.reject(new TypeError("Failed to fetch")), /We couldn't confirm whether the transaction went through/],
      ["it doesn't say that it sent nothing", refuse({ code: "high_congestion" }), /We couldn't confirm whether the transaction went through/],
      ["it can't cover the fee", busy, /This can't be done right now, and nothing was sent\. Try again later\./],
      ["it only asks to wait", refuse({ code: "rate_limited", not_sent: true }, 429), /Too many fee-free requests/],
      ["the call itself would fail", refuse({ code: "invalid_transaction", not_sent: true }, 400), /It can't be completed right now\. Nothing was sent\./],
    ])("never offers to pay for the copies when %s", async (_, answer, says) => {
      const { wallet } = await open(<IssueModal item={publishable} onClose={() => {}} />, answer);
      await issue();
      expect(await screen.findByRole("alert")).toHaveTextContent(says);
      expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it("counts the copies left by the chain once it says that they ran out, whatever the catalogue still says", async () => {
      const { wallet, relay } = await open(<IssueModal item={publishable} onClose={() => {}} />, busy);
      restoreChain!();
      restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "items" ? ["epic", 1000n, 1000n, 0n, BOOK.creator, "", ""] : 0n) } } });
      await issue();
      expect((await screen.findByRole("alert")).textContent).toBe("No copies are left to issue, so nothing was sent.");
      expect(screen.getByText("“Cyber Boots” · 0 left to issue")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Issue" })).toBeDisabled();
      expect(screen.queryByText(/You can issue at most/)).toBeNull();
      expect([wallet.signed.length, relay.posts]).toEqual([0, 0]);
    });

    it("asks for fewer copies when some are left, and issues again once they fit", async () => {
      await open(<IssueModal item={publishable} onClose={() => {}} />, busy);
      restoreChain!();
      restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "items" ? ["epic", 1000n, 998n, 0n, BOOK.creator, "", ""] : 0n) } } });
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "3" } });
      await issue();
      expect((await screen.findByRole("alert")).textContent).toBe("Only 2 copies are left to issue, so nothing was sent.");
      expect(screen.getByText("“Cyber Boots” · 2 left to issue")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Issue" })).toBeDisabled();
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "2" } });
      expect(screen.getByRole("button", { name: "Issue" })).toBeEnabled();
    });

    it("says that an earlier batch is the one in doubt when another one is issued, and issues that same one again", async () => {
      const answers = [async () => Promise.reject(new TypeError("Failed to fetch")), busy];
      const { wallet, relay } = await open(<IssueModal item={publishable} onClose={() => {}} />, () => answers.shift()!());
      await issue();
      await screen.findByRole("alert");
      cleanup();
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <StoryShell who="web3" wallet={wallet} host={{ walletKind: "web3", provider: () => wallet as never }}>
              <IssueModal item={publishable} onClose={() => {}} />
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "2" } });
      await issue();
      expect((await screen.findByRole("alert")).textContent).toBe(
        "We couldn't confirm an earlier batch of copies from this collection, so nothing was sent now. It may still go through, so check if those copies arrived before you try again. For now, you can only send that same batch, with the same addresses and amounts.",
      );
      expect([wallet.signed.length, relay.posts]).toEqual([1, 1]);
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "1" } });
      await issue();
      await waitFor(() => expect(relay.posts).toBe(2));
      const [first, second] = wallet.signed.map((typed) => (typeof typed === "string" ? JSON.parse(typed) : typed).message);
      expect(second).toEqual(first);
      expect(wallet.sent).toHaveLength(0);
    });

    describe("opened again after a batch whose answer was lost", () => {
      const reopen = (wallet: Awaited<ReturnType<typeof open>>["wallet"], item = publishable, initialRecipients?: string[]) => {
        cleanup();
        render(
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <MemoryRouter>
              <StoryShell who="web3" wallet={wallet} host={{ walletKind: "web3", provider: () => wallet as never }}>
                <IssueModal item={item} initialRecipients={initialRecipients} onClose={() => {}} />
              </StoryShell>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      };
      const filled = () => screen.getAllByRole("group", { name: /^Recipient / }).map((row) => [within(row).getByLabelText<HTMLInputElement>("Address").value.toLowerCase(), within(row).getByLabelText<HTMLInputElement>("Amount").value]);
      const BATCH = [
        [BOOK.reseller, "2"],
        [BOOK.creator, "1"],
      ].map(([address, amount]) => [address!.toLowerCase(), amount]);
      /** Sends `BATCH`, whose answer is lost, and closes the dialog. */
      async function lost() {
        const answers = [async () => Promise.reject(new TypeError("Failed to fetch")), busy];
        const opened = await open(<IssueModal item={publishable} initialRecipients={[BOOK.reseller, BOOK.creator]} onClose={() => {}} />, () => answers.shift()!());
        fireEvent.change(screen.getAllByLabelText("Amount")[0]!, { target: { value: "2" } });
        await press("Issue");
        await screen.findByRole("alert");
        return opened;
      }

      it("has that batch filled in, and sends that same one", async () => {
        const { wallet, relay } = await lost();
        reopen(wallet, publishable, [BOOK.creator]);
        expect(filled()).toEqual(BATCH);
        const notices = () => screen.getAllByText(/copies/i).filter((n) => /couldn't confirm/i.test(n.textContent!));
        expect(notices().map((n) => n.textContent)).toEqual(["We couldn't confirm your last batch of copies, so it's filled in here. It may still go through, so check if those copies arrived before you send it again."]);
        expect(screen.getByRole("button", { name: "Issue" })).toBeEnabled();
        await press("Issue");
        await waitFor(() => expect(relay.posts).toBe(2));
        expect(screen.queryByText(/filled in here/)).toBeNull();
        const [first, second] = wallet.signed.map((typed) => (typeof typed === "string" ? JSON.parse(typed) : typed).message);
        expect(second).toEqual(first);
        expect(wallet.sent).toHaveLength(0);
      });

      it("doesn't fill it in for another item of the collection", async () => {
        const { wallet } = await lost();
        reopen(wallet, { ...publishable, blockchainItemId: "7" });
        expect(filled()).toEqual([["", "1"]]);
        expect(screen.queryByText(/filled in here/)).toBeNull();
      });

      it("empties the form on the press that finds that batch over, so a second press can't issue it twice", async () => {
        const { wallet, relay } = await lost();
        reopen(wallet);
        restoreChain!();
        restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "items" ? ["epic", 1000n, 1n, 0n, BOOK.creator, "", ""] : 1n) } } });
        await press("Issue");
        await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/has finished, so nothing new was sent/));
        expect(filled()).toEqual([["", "1"]]);
        expect(screen.getByRole("button", { name: "Issue" })).toBeDisabled();
        expect([wallet.signed.length, relay.posts]).toEqual([1, 1]);
      });
    });

    it("sends nothing on the press that finds the earlier batch arrived, and says that it finished", async () => {
      const answers = [async () => Promise.reject(new TypeError("Failed to fetch")), busy];
      const { wallet, relay } = await open(<IssueModal item={publishable} onClose={() => {}} />, () => answers.shift()!());
      await issue();
      await screen.findByRole("alert");
      cleanup();
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <StoryShell who="web3" wallet={wallet} host={{ walletKind: "web3", provider: () => wallet as never }}>
              <IssueModal item={publishable} onClose={() => {}} />
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      restoreChain!();
      restoreChain = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: (fn) => (fn === "items" ? ["epic", 1000n, 1n, 0n, BOOK.creator, "", ""] : 1n) } } });
      await issue();
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/has finished, so nothing new was sent/));
      expect([wallet.signed.length, relay.posts, wallet.sent.length]).toEqual([1, 1, 0]);
    });

    it("never offers to pay for the copies while an earlier request may still go through", async () => {
      const answers = [async () => Promise.reject(new TypeError("Failed to fetch")), busy];
      const { wallet, relay } = await open(<IssueModal item={publishable} onClose={() => {}} />, () => answers.shift()!());
      await issue();
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm whether the transaction went through");
      cleanup();
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <StoryShell who="web3" wallet={wallet} host={{ walletKind: "web3", provider: () => wallet as never }}>
              <IssueModal item={publishable} onClose={() => {}} />
            </StoryShell>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await issue();
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm whether the transaction went through");
      expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
      expect([relay.posts, wallet.sent.length]).toEqual([2, 0]);
    });

    const EMAIL_WRITES: [string, React.ReactElement, () => Promise<void>][] = [
      ["the copies", <IssueModal item={publishable} onClose={() => {}} />, issue],
      ["the collection's permission", <PrimaryListModal item={publishable} onClose={() => {}} />, async () => {
        fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
        await press("Enable & put on sale");
      }],
    ];
    describe.each(EMAIL_WRITES)("tells an email account, for %s,", (_, dialog, ask) => {
      it.each([
        ["doesn't cover it", { code: "high_congestion", message: "gas price 900 gwei is over the cap", not_sent: true }, 503],
        ["says that it would fail", { code: "invalid_transaction", message: "execution reverted", not_sent: true }, 400],
      ])("to try again later, with no wallet nor fee to pay, when the relay %s", async (_why, body, status) => {
        const { wallet, relay } = await open(dialog, refuse(body, status), { who: "web2", minter: false });
        await ask();
        expect((await screen.findByRole("alert")).textContent).toBe("This can't be done right now, and nothing was sent. Try again later.");
        expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
        expect([relay.posts, wallet.sent.length]).toEqual([1, 0]);
      });

      it("that it can't tell when the relay doesn't say that it sent nothing", async () => {
        const { wallet } = await open(dialog, refuse({ code: "invalid_transaction", message: "execution reverted" }, 400), { who: "web2", minter: false });
        await ask();
        expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm whether the transaction went through.");
        expect(wallet.sent).toHaveLength(0);
      });
    });

    it("enables a collection again over a try that may still go through only once its creator is warned", async () => {
      const node = <PrimaryListModal item={publishable} onClose={() => {}} />;
      const enable = async () => {
        fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
        await press("Enable & put on sale");
      };
      const first = await open(node, busy, { minter: false });
      await enable();
      first.wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(await screen.findByTestId("shop-primary-pays"));
      await waitFor(() => expect(screen.queryByTestId("shop-primary-pays")).toBeNull());
      await press("Enable & put on sale");
      const warned = await screen.findByTestId("shop-primary-warned");
      expect([first.relay.posts, first.wallet.sent.length]).toEqual([1, 0]);
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("shop-primary-pays")).toHaveTextContent("you may pay the network fee twice.");
      expect([first.relay.posts, first.wallet.sent.length]).toEqual([2, 0]);
    });

    it("asks before the wallet pays to let the Shop sell a collection, and signs the listing after it", async () => {
      const { wallet, relay } = await open(<PrimaryListModal item={publishable} onClose={() => {}} />, busy, { minter: false });
      fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
      await press("Enable & put on sale");
      const pays = await screen.findByTestId("shop-primary-pays");
      expect(pays).toHaveTextContent(HIGH_FEES);
      expect(pays).toHaveTextContent("This only enables sales for “Neon Nights”. You sign the listing in the next step.");
      expect(wallet.sent).toHaveLength(0);
      const signed = wallet.signed.length;
      await payTheFee();
      await waitFor(() => expect(wallet.signed).toHaveLength(signed + 1));
      expect((wallet.signed.at(-1) as { primaryType: string }).primaryType).toBe("Trade");
      expect([relay.posts, wallet.sent.length]).toEqual([1, 1]);
    });

    const takes = async () => new Response(JSON.stringify({ ok: true, txHash: `0x${"a".repeat(64)}` }));
    const lostThenAgain = async (wallet: ReturnType<typeof fakeWallet>) => {
      wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(await screen.findByTestId("shop-primary-pays"));
      await waitFor(() => expect(screen.queryByTestId("shop-primary-pays")).toBeNull());
      await press("Enable & put on sale");
      fireEvent.click(within(await screen.findByTestId("shop-primary-warned")).getByRole("button", { name: "Try again" }));
    };
    it.each<[string, (() => Promise<Response>)[], (wallet: ReturnType<typeof fakeWallet>) => Promise<void>]>([
      ["with no fee", [takes], async () => {}],
      ["with the fee paid", [busy], async () => payTheFee(await screen.findByTestId("shop-primary-pays"))],
      ["on a warned try", [busy, takes], lostThenAgain],
    ])("tells My Store of the listing once, when the Shop has taken it, after enabling the collection %s", async (_, answers, goOn) => {
      const { setShopClient } = await import("@shop/api/document-client");
      const { fakeShop } = await import("@/features/shop/market/testing");
      onTestFinished(() => setShopClient(null));
      const told = vi.mocked(confirmItemListed);
      told.mockClear();
      let accept!: () => void;
      const accepted = new Promise<void>((resolve) => (accept = resolve));
      let posted = 0;
      setShopClient(
        fakeShop([{ method: "POST", path: /^\/v1\/trades$/, reply: async ({ body }) => (posted++, await accepted, { status: 201, body: { ok: true, data: { ...(body as object), id: "p-1", contract: MARKET } } }) }]).client,
      );
      const { wallet } = await open(<PrimaryListModal item={publishable} onClose={() => {}} />, () => answers.shift()!(), { minter: false });
      fireEvent.change(await screen.findByLabelText("Price"), { target: { value: "15" } });
      await press("Enable & put on sale");
      await goOn(wallet);
      await waitFor(() => expect(posted).toBe(1));
      expect(told).not.toHaveBeenCalled();
      await act(async () => accept());
      await screen.findByTestId("shop-primary-listed");
      expect(told.mock.calls).toEqual([[{ account: wallet.address, contractAddress: BOOK.collection, itemId: publishable.blockchainItemId, priceCredits: 15, tradeId: "p-1" }]]);
    });
  });

  it("the import tool lists creations for credits and shows owned resales staying in MANA, never importable", async () => {
    const creation: ImportItem = { oldTradeId: "o1", listingType: "primary", contractAddress: BOOK.collection, itemId: "7", tokenId: null, name: "Neon Jacket", thumbnail: "", rarity: "rare", category: "wearable", wearableCategory: null, manaWei: MANA(3), available: 25, network: "MATIC", chainId: 137, suggestedCredits: 15 };
    const owned: ImportItem = { ...creation, oldTradeId: "o2", listingType: "secondary", itemId: null, tokenId: "42", name: "Resold Visor", suggestedCredits: null };
    // Without the Marketplace the resales are not shown at all; the creations are.
    const without = await renderAlone(<ImportListingsView creations={[creation]} owned={[owned]} onClose={() => {}} />);
    expect(screen.getAllByTestId("shop-import-row")).toHaveLength(1);
    expect(screen.queryByTestId("shop-import-owned")).toBeNull();
    without.unmount();
    onTestFinished(marketplaceOn());
    await renderAlone(<ImportListingsView creations={[creation]} owned={[owned]} onClose={() => {}} />);
    expect(screen.getAllByTestId("shop-import-row")).toHaveLength(1);
    const include = screen.getByRole("checkbox", { name: "Include Neon Jacket" });
    expect(include).toBeChecked();
    fireEvent.click(include);
    expect(include).not.toBeChecked();
    expect(screen.getByText(/^0 items selected/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "List 0 items" })).toBeDisabled();
    fireEvent.click(include);
    expect(screen.getByRole("button", { name: "List 1 item" })).toBeEnabled();
    expect(screen.getByLabelText("Price in Credits for Neon Jacket")).toHaveValue("15");
    const ownedPanel = screen.getByTestId("shop-import-owned");
    expect(ownedPanel).toHaveTextContent("Resales stay in MANA");
    expect(within(ownedPanel).queryByRole("checkbox")).toBeNull();
    expect(within(ownedPanel).getByRole("link", { name: "Change price" })).toHaveAttribute("href", `/shop/token/${BOOK.collection}/42/sell`);
    fireEvent.change(screen.getByPlaceholderText("Credits"), { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "List 1 item" })).toBeDisabled();
  });

  it("the import panel says what there is to move and opens the dialog to price and list it", async () => {
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    const listed = { oldTradeId: "o1", listingType: "primary", contractAddress: BOOK.collection, itemId: "7", tokenId: null, name: "Neon Jacket", thumbnail: "", rarity: "rare", category: "wearable", wearableCategory: null, manaWei: MANA(3), available: 25, network: "MATIC", chainId: 137 };
    setShopClient(fakeShop([{ method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ body: { data: [listed] } }) }]).client);
    try {
      await renderAlone(<ImportListings />);
      expect(await screen.findByTestId("shop-import-launcher")).toHaveTextContent("1 of your creations is listed in MANA only.");
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Review and list" }));
      const dialog = screen.getByRole("dialog", { name: "Bring your listings into the Shop" });
      expect(within(dialog).getAllByTestId("shop-import-row")).toHaveLength(1);
      expect(within(dialog).getByRole("button", { name: /^List \d+ items?$/ })).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      setShopClient(null);
    }
  });

  it("a web2 account holding MANA is shown no owned resales to reprice: selling is a web3 wallet's", async () => {
    const creation: ImportItem = { oldTradeId: "o1", listingType: "primary", contractAddress: BOOK.collection, itemId: "7", tokenId: null, name: "Neon Jacket", thumbnail: "", rarity: "rare", category: "wearable", wearableCategory: null, manaWei: MANA(3), available: 25, network: "MATIC", chainId: 137, suggestedCredits: 15 };
    const owned: ImportItem = { ...creation, oldTradeId: "o2", listingType: "secondary", itemId: null, tokenId: "42", name: "Resold Visor", suggestedCredits: null };
    onTestFinished(marketplaceOn());
    await renderAlone(
      <ShopManaHeldContext.Provider value={true}>
        <ImportListingsView creations={[creation]} owned={[owned]} onClose={() => {}} />
      </ShopManaHeldContext.Provider>,
      "web2",
    );
    expect(screen.getAllByTestId("shop-import-row")).toHaveLength(1);
    expect(screen.queryByTestId("shop-import-owned")).toBeNull();
    expect(screen.queryByRole("link", { name: "Change price" })).toBeNull();
  });
});

describe("an email account's own store, signed in-app: everything there is gasless on Polygon", () => {
  /** An email account's in-app wallet, with the page's real typed-data check; the factories confirm any collection. */
  async function inApp() {
    const { managedShopProvider } = await import("@/data/lib/auth/shop-wallet");
    const { managedTypedDataCheck } = await import("@/data/lib/auth/managed-typed-data");
    const wallet = fakeWallet();
    const signed: string[] = [];
    const factories = async () => `0x${"0".repeat(63)}1`;
    const provider = managedShopProvider(
      wallet.address,
      async (typed) => {
        signed.push(String((typed as { primaryType?: unknown }).primaryType));
        // Signed by the account itself: the relay is handed nothing that another one signed.
        return (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))] })) as string;
      },
      managedTypedDataCheck(() => factories),
    );
    // Every method the page asks of it, a send included. Recorded on the same object: the in-app wallet's bound signer is
    // registered for it, not for a wrapper.
    const asked: string[] = [];
    const request = provider.request.bind(provider);
    provider.request = ((args: { method: string; params?: unknown }) => (asked.push(args.method), request(args as never))) as typeof provider.request;
    return { wallet, provider, signed, asked };
  }

  async function renderInApp(node: React.ReactNode, wallet: ReturnType<typeof fakeWallet>, provider: unknown, routes: FakeRoute[]) {
    const { setShopClient } = await import("@shop/api/document-client");
    const { fakeShop } = await import("@/features/shop/market/testing");
    const shop = fakeShop(routes, { signer: wallet.address });
    setShopClient(shop.client);
    onTestFinished(() => setShopClient(null));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web2" wallet={wallet} host={{ provider: () => provider as never }}>
            {node}
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {});
    return shop;
  }

  it("puts its own item on sale for credits, with no wallet to connect", async () => {
    const { wallet, provider, signed } = await inApp();
    const posted: unknown[] = [];
    await renderInApp(<PrimaryListModal item={publishable} onClose={() => {}} />, wallet, provider, [
      { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "p-1", contract: MARKET } } }) },
    ]);
    expect(screen.queryByTestId("shop-wallet-required")).toBeNull();
    // As the Shop words it for an email account: nothing about a wallet, and listing is instant once the collection is ready.
    expect(screen.getByLabelText("Price")).toHaveAccessibleDescription(expect.not.stringContaining("wallet"));
    expect(await screen.findByText("This collection is ready — publishing is instant.")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("10"), { target: { value: "15" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Put on sale" }));
    expect(await screen.findByTestId("shop-primary-listed")).toHaveTextContent("15 Credits");
    expect(signed).toEqual(["Trade"]);
    expect(posted[0]).toMatchObject({ signer: wallet.address.toLowerCase(), sent: [{ assetType: 4, itemId: "8" }], received: [{ beneficiary: wallet.address }] });
  });

  it("starts a discount, one signature and no transaction", async () => {
    const { wallet, provider, signed, asked } = await inApp();
    const shop = await renderInApp(
      <SellerDiscountModal
        collection={{ contractAddress: BOOK.collection, name: "Neon Nights", listedCount: 1, examplePriceCredits: 10, items: [{ key: "k", name: "x", thumbnail: "", priceCredits: 10, state: "discounted", remainingSupply: 1 }] }}
        onClose={() => {}}
      />,
      wallet,
      provider,
      [{ method: "POST", path: /^\/v1\/coupons$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "c-1", status: "active" } } }) }],
    );
    expect(screen.queryByTestId("shop-wallet-required")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(shop.requests.some((r) => r.method === "POST" && r.url.pathname.endsWith("/v1/coupons"))).toBe(true));
    expect(signed).toEqual(["Coupon"]);
    expect(asked).not.toContain("eth_sendTransaction");
  });

  it("words its steps for the signer the host has: a browser wallet the session can't vouch for still confirms, though it only relays", async () => {
    const { useRelaysOnly, useSignsInApp } = await import("@/features/shop/market/components/kit");
    const hosted = (walletKind: "web3" | "managed") => ({ children }: { children: React.ReactNode }) => (
      <StoryShell who="web2" host={{ walletKind, web3Usable: false, provider: () => fakeWallet() as never }}>
        {children}
      </StoryShell>
    );
    const read = () => ({ inApp: useSignsInApp(), relayOnly: useRelaysOnly() });
    expect(renderHook(read, { wrapper: hosted("web3") }).result.current).toEqual({ inApp: false, relayOnly: true });
    expect(renderHook(read, { wrapper: hosted("managed") }).result.current).toEqual({ inApp: true, relayOnly: true });
  });

  it("issues copies through the relay, never sending them itself", async () => {
    const { wallet, provider, signed, asked } = await inApp();
    // The relay's request, over the page's own answers.
    const relayed: string[] = [];
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (new URL(String(url), "http://x").pathname.endsWith("/transactions")) relayed.push(String(init?.body));
      return answer(url, init);
    }) as typeof fetch;
    await renderInApp(<IssueModal item={publishable} onClose={() => {}} />, wallet, provider, []);
    expect(screen.queryByTestId("shop-wallet-required")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("0x…"), { target: { value: BOOK.reseller } });
    fireEvent.click(screen.getByRole("button", { name: "Issue" }));
    expect(await screen.findByTestId("shop-issue-done")).toHaveTextContent("Issued 1 copy of “Cyber Boots”.");
    expect(signed).toEqual(["MetaTransaction"]);
    expect(relayed).toHaveLength(1);
    expect(asked).not.toContain("eth_sendTransaction");
  });
});
