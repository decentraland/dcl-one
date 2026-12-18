import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogPreviewQuery } from "./catalog-preview-query";

const input = { op: "items", page: 1, category: "wearable", q: "Hat & Cap" } as const;

afterEach(() => vi.unstubAllGlobals());

describe("the isolated public catalog query", () => {
  it("keys by source, request and discount visibility", () => {
    const options = catalogPreviewQuery(input, true);
    expect(options.queryKey).toEqual(["shop-catalog-preview", "org", input, true]);
    expect(options.queryKey).not.toEqual(catalogPreviewQuery(input, false).queryKey);
    expect(options.queryKey).not.toEqual(catalogPreviewQuery({ ...input, page: 2 }, true).queryKey);
    expect(options).toMatchObject({ gcTime: 0, staleTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  });

  it("sends a credential-free request only to the preview resource", async () => {
    const result = { page: 1, pageCount: 1, rows: [], hasNext: false, partial: false };
    const fetcher = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient();
    await expect(client.fetchQuery(catalogPreviewQuery(input, true))).resolves.toEqual(result);
    expect(fetcher).toHaveBeenCalledWith("/api/shop-catalog?catalog=org&op=items&category=wearable&q=Hat+%26+Cap", {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: expect.any(AbortSignal),
    });
    client.clear();
  });

  it.each([false, true])("releases a failed response and preserves its HTTP status when cancellation fails=%s", async (fails) => {
    const cancel = vi.fn(async () => {
      if (fails) throw new Error("Stream already closed");
    });
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const client = new QueryClient();
    await expect(client.fetchQuery(catalogPreviewQuery(input, true))).rejects.toMatchObject({ status: 503 });
    expect(cancel).toHaveBeenCalledOnce();
    client.clear();
  });

  it("refuses a remote image in an otherwise valid row", async () => {
    const row = {
      name: "Hat", category: "wearable", contractAddress: "0x1111111111111111111111111111111111111111",
      image: "https://evil.test/asset", itemId: "1", priceCredits: 4,
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ page: 1, pageCount: 1, rows: [row], partial: false, hasNext: false })));
    const client = new QueryClient();
    await expect(client.fetchQuery(catalogPreviewQuery(input, true))).rejects.toThrow();
    client.clear();
  });
});
