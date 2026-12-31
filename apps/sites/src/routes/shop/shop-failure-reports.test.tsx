// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useWrite } from "@/features/shop/market/components/kit";
import { reportShopFailure } from "@/features/shop/market/lib/failureReport";
import CreatorSales from "@/features/shop/seller/components/CreatorSales";
import { fakeWallet } from "@/features/shop/market/testing";
import { COUPON_MANAGERS } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";

import { StoryShell } from "./market-test-harness";

vi.mock("@/features/shop/market/lib/failureReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/shop/market/lib/failureReport")>()),
  reportShopFailure: vi.fn(async () => {}),
}));

const shell = (who: "web3" | "web2") =>
  function Shell({ children }: { children: ReactNode }) {
    return <StoryShell who={who}>{children}</StoryShell>;
  };

describe("when a screen's write fails", () => {
  afterEach(() => {
    vi.mocked(reportShopFailure).mockClear();
  });

  it.each([
    ["a browser wallet", "web3", "web3"],
    ["an email account's in-app signer", "web2", "web2"],
  ] as const)("should report it once, with the screen's flow and %s, and still end as it did", async (_who, who, account) => {
    const { result } = renderHook(() => useWrite(false, { flow: "save_to_list" }), { wrapper: shell(who) });
    const error = new Error("the API said no");
    let ok = true;
    await act(async () => {
      ok = await result.current.run("Saving…", "Saved.", async () => {
        throw error;
      });
    });
    expect(ok).toBe(false);
    expect(result.current.state).toEqual({ kind: "failed", error });
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "save_to_list", error, account });
  });

  it.each([
    ["Polygon", CHAIN.POLYGON],
    ["Ethereum", CHAIN.ETHEREUM],
  ])("should report the chain the screen acts on, here %s", async (_name, chainId) => {
    const { result } = renderHook(() => useWrite(false, { flow: "make_offer", chainId }), { wrapper: shell("web3") });
    const error = new Error("x");
    await act(async () => {
      await result.current.run("Sending…", "Sent.", async () => {
        throw error;
      });
    });
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "make_offer", chainId, error, account: "web3" });
  });

  it("should still end failed, and return false, when the report itself throws", async () => {
    vi.mocked(reportShopFailure).mockImplementationOnce(() => {
      throw new Error("report broke");
    });
    const { result } = renderHook(() => useWrite(false, { flow: "list_save" }), { wrapper: shell("web3") });
    const error = new Error("x");
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.run("Saving…", "Saved.", async () => {
        throw error;
      });
    });
    expect(ok).toBe(false);
    expect(result.current.state).toEqual({ kind: "failed", error });
  });

  it("should report nothing when the write goes through, or when the screen names no flow", async () => {
    const named = renderHook(() => useWrite(false, { flow: "list_save" }), { wrapper: shell("web3") });
    await act(async () => {
      await named.result.current.run("Saving…", "Saved.", async () => null);
    });
    const unnamed = renderHook(() => useWrite(), { wrapper: shell("web3") });
    await act(async () => {
      await unnamed.result.current.run("Saving…", "Saved.", async () => {
        throw new Error("x");
      });
    });
    expect(reportShopFailure).not.toHaveBeenCalled();
  });
});
describe("when ending a discount from its row fails", () => {
  afterEach(() => {
    vi.mocked(reportShopFailure).mockClear();
  });

  /** One running sale of `wallet`'s, its writes going through `provider`. */
  const mountSale = (wallet: ReturnType<typeof fakeWallet>, provider: unknown) => {
    const sale = {
      id: "row-1",
      signer: wallet.address,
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
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["creator-sales", wallet.address.toLowerCase()], [sale]);
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <StoryShell who="web3" wallet={wallet} host={{ provider: () => provider as never }}>
            <CreatorSales address={wallet.address} saleable={[]} names={{}} />
          </StoryShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it("should warn of a try the wallet never answered before the row's own button sends one more", async () => {
    const wallet = fakeWallet();
    let asked = 0;
    const request = wallet.request.bind(wallet);
    wallet.request = (async (args: { method: string }) => {
      if (args.method === "eth_sendTransaction" && asked++ === 0) throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 });
      return request(args as never);
    }) as typeof wallet.request;
    mountSale(wallet, wallet);
    fireEvent.click(await screen.findByRole("button", { name: "End now" }));
    await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: "End now" }));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert")).toHaveTextContent(/^We couldn't confirm your last try\. .* you may pay the network fee twice\.$/);
    fireEvent.click(again);
    expect(asked).toBe(1);
    await act(async () => void (await new Promise((r) => setTimeout(r, 600))));
    fireEvent.click(again);
    await waitFor(() => expect(asked).toBe(2));
  });

  it("should report one end_sale failure with the row's own chain", async () => {
    const wallet = fakeWallet();
    const declined = Object.assign(new Error("User rejected the request."), { code: 4001 });
    const provider = { request: async () => Promise.reject(declined) };
    mountSale(wallet, provider);
    fireEvent.click(await screen.findByRole("button", { name: "End now" }));
    await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "end_sale", chainId: CHAIN.POLYGON, error: declined, account: "web3" });
  });
});
