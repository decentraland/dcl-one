import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShopClient } from "./shop";
import { ShopApiError } from "./client";
import { readPages } from "./pages";
import { fetchOwnedLand } from "../land/api";
import { fetchOpenOrderById } from "../market/lib/api";

const refusal = (status: number) => new ShopApiError("refused", status, "/v1/sales");
/** A host's wait: it ends early, refused, once the read is left. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  });
/** A route of `total` numbered rows, 100 a page at most; `fail` throws what it returns for a request, by its number. */
function route(total: number, fail: (request: number) => unknown = () => null) {
  const skips: number[] = [];
  const read = async ({ first, skip }: { first: number; skip: number }) => {
    skips.push(skip);
    const error = fail(skips.length);
    if (error) throw error;
    return { data: Array.from({ length: Math.max(0, Math.min(first, 100, total - skip)) }, (_, i) => skip + i), total };
  };
  return { read, skips };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a read made of pages", () => {
  it("asks again for a page the server was too busy for, and keeps the ones it read", async () => {
    const { read, skips } = route(250, (n) => (n === 2 || n === 3 ? refusal(503) : null));
    const out = readPages(read, 1000, { sleep });
    await vi.runAllTimersAsync();
    expect((await out).rows).toEqual(Array.from({ length: 250 }, (_, i) => i));
    expect(skips).toEqual([0, 100, 100, 100, 200]);
  });

  it.each([
    ["a page still refused after two more tries", 503, 3],
    ["any other failure, at once", 500, 1],
  ])("fails on %s", async (_, status, requests) => {
    const { read, skips } = route(250, () => refusal(status));
    const out = expect(readPages(read, 1000, { sleep })).rejects.toMatchObject({ status });
    await vi.runAllTimersAsync();
    await out;
    expect(skips).toHaveLength(requests);
  });

  it("reads the list again, once, when a row left it between two pages", async () => {
    const { read, skips } = route(250);
    // The first row ends after the first page, and another one after each later page.
    const leaving = (each: boolean) => async (page: { first: number; skip: number }) => {
      const gone = skips.length === 0 ? 0 : each ? skips.length : 1;
      const { data, total } = await read({ ...page, skip: page.skip + gone });
      return { data: data.slice(0, 250 - gone - page.skip), total: total - gone };
    };
    expect((await readPages(leaving(false), 1000, { sleep })).rows).toEqual(Array.from({ length: 249 }, (_, i) => i + 1));
    expect(skips).toHaveLength(5);
    skips.length = 0;
    await readPages(leaving(true), 1000, { sleep });
    expect(skips).toHaveLength(5);
  });

  it("asks for nothing more once its read was left, between pages or while it waits", async () => {
    for (const fail of [() => null, () => refusal(503)]) {
      const left = new AbortController();
      const { read, skips } = route(500, fail);
      const out = expect(readPages(async (page) => read(page).finally(() => void setTimeout(() => left.abort())), 1000, { signal: left.signal, sleep })).rejects.toMatchObject({ name: "AbortError" });
      if (fail()) await vi.advanceTimersByTimeAsync(1);
      else left.abort();
      await out;
      await vi.runAllTimersAsync();
      expect(skips.length).toBeLessThanOrEqual(1);
    }
  });
});

describe("the reads of an account's own things", () => {
  const market = (rows: unknown[]) => {
    const page = async ({ first, skip = 0 }: { first: number; skip?: number }) => ({ data: rows.slice(skip, skip + Math.min(100, first)), total: rows.length });
    return { market: { nfts: page, orders: page } } as unknown as ShopClient;
  };

  it("find all the LAND of an account of more than 100", async () => {
    expect(await fetchOwnedLand("0xA", { client: market(Array.from({ length: 230 }, (_, i) => ({ nft: { id: `${i}` } }))) })).toHaveLength(230);
  });

  it("find an open order past the first 100", async () => {
    const orders = Array.from({ length: 230 }, (_, i) => ({ id: `o-${i}`, tokenId: "1" }));
    expect(await fetchOpenOrderById(market(orders), "0xA", "o-229")).toEqual(orders[229]);
  });
});
