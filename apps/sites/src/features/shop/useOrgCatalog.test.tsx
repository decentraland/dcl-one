// @vitest-environment jsdom
import "./test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { RemoteFlagsProvider } from "@dcl/one-ui/apps/shop/remote-flags";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import type { OrgRequest, OrgRow } from "@/data/lib/shop/org-catalog";
import { useOrgCatalog } from "./useOrgCatalog";

const item: OrgRow = {
  name: "Tablet", category: "wearable", contractAddress: "0x1111111111111111111111111111111111111111",
  itemId: "0", priceCredits: 9, compareAtCredits: 12,
};

function mount(request: OrgRequest, sales = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const answer = { flags: { "dapps-shop-creator-sales": sales, "dapps-shop-marketplace-features": true }, variants: {} };
  onTestFinished(() => client.clear());
  return renderHook((input: OrgRequest) => useOrgCatalog(input), {
    initialProps: request,
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <RemoteFlagsProvider answer={answer}>{children}</RemoteFlagsProvider>
      </QueryClientProvider>
    ),
  });
}

function page(row: OrgRow) {
  return Response.json({ page: 1, pageCount: 1, rows: [row], hasNext: false, partial: false });
}

describe("the preview's browser reads", () => {
  it("cancels the old page without showing its results on the new page or after leaving the preview", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    const { rerender, unmount, result } = mount({ op: "items", page: 1 });
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const first = fetcher.mock.calls[0]![1]!.signal;
    expect(first?.aborted).toBe(false);
    rerender({ op: "items", page: 2 });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(first?.aborted).toBe(true);
    expect(result.current.rows).toEqual([]);
    const second = fetcher.mock.calls[1]![1]!.signal;
    unmount();
    expect(second?.aborted).toBe(true);
  });

  it.each([true, false])("rechecks expired prices on history restoration with deals=%s", async (deals) => {
    const saleEndsAt = Date.now() + 60_000;
    const fetcher = vi.fn(async () => page({ ...item, saleEndsAt }));
    vi.stubGlobal("fetch", fetcher);
    const { result } = mount({ op: "items", page: 1, deals });
    await waitFor(() => expect(result.current.rows[0]?.priceCredits).toBe(9));
    act(() => {
      vi.setSystemTime(saleEndsAt + 1);
      window.dispatchEvent(new Event("pageshow"));
    });
    if (deals) expect(result.current.rows).toEqual([]);
    else expect(result.current.rows[0]).toMatchObject({ priceCredits: 12, compareAtCredits: undefined });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("keeps sales switched off when a response carries a discount", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page({ ...item, saleEndsAt: Date.now() + 60_000 })));
    const { result } = mount({ op: "items", page: 1 }, false);
    await waitFor(() => expect(result.current.rows[0]).toMatchObject({ priceCredits: 12, compareAtCredits: undefined }));
  });

  it("drops a LAND listing even when expiry outlasts one browser timer", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const month = 31 * 86_400_000;
    const saleEndsAt = Date.now() + month;
    const estate: OrgRow = {
      name: "Estate", category: "estate", tokenId: "99", contractAddress: LAND_NETWORKS[CHAIN.ETHEREUM].estate,
      manaWei: "1000000000000000000", saleEndsAt,
    };
    vi.stubGlobal("fetch", vi.fn(async () => page(estate)));
    const { result } = mount({ op: "lands", page: 1 });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(result.current.rows).toEqual([estate]);
    await act(() => vi.advanceTimersByTimeAsync(month - 101));
    expect(result.current.rows).toEqual([estate]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.rows).toEqual([]);
  });
});
