// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider, useInfiniteQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRefreshFailed } from "./useRefreshFailed";

describe("when a paged list is read again", () => {
  let client: QueryClient;
  let read: ReturnType<typeof vi.fn<(list: string, page: number) => Promise<string>>>;
  let hook: ReturnType<typeof renderList>;

  function renderList() {
    return renderHook(
      ({ list }) => {
        const query = useInfiniteQuery({
          queryKey: [list],
          initialPageParam: 0,
          queryFn: ({ pageParam }) => read(list, pageParam),
          getNextPageParam: (_last, pages) => pages.length,
          staleTime: Infinity,
        });
        return { query, failed: useRefreshFailed(query) };
      },
      {
        initialProps: { list: "one" },
        wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
      },
    );
  }

  beforeEach(async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    read = vi.fn(async (list: string, page: number) => `${list} ${page}`);
    hook = renderList();
    await waitFor(() => expect(hook.result.current.query.isSuccess).toBe(true));
    read.mockRejectedValue(new Error("503"));
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    cleanup();
    client.clear();
  });

  describe("and it waits for a connection after a next page failed", () => {
    beforeEach(async () => {
      await act(() => hook.result.current.query.fetchNextPage());
      await waitFor(() => expect(hook.result.current.query.isFetchNextPageError).toBe(true));
      onlineManager.setOnline(false);
      act(() => void client.invalidateQueries({ queryKey: ["one"] }));
      await waitFor(() => expect(hook.result.current.query.fetchStatus).toBe("paused"));
    });

    it("should not count as failed", () => {
      expect(hook.result.current.failed).toBe(false);
    });
  });

  describe("and it fails before another list is shown", () => {
    beforeEach(async () => {
      await act(() => client.invalidateQueries({ queryKey: ["one"] }));
      await waitFor(() => expect(hook.result.current.failed).toBe(true));
      read.mockResolvedValue("read");
      hook.rerender({ list: "two" });
      await waitFor(() => expect(hook.result.current.query.data?.pages).toEqual(["read"]));
    });

    it("should not count as a failure of the other list", () => {
      expect(hook.result.current.failed).toBe(false);
    });
  });
});
