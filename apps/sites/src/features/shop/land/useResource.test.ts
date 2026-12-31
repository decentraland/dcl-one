// @vitest-environment jsdom
import "../test-setup";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useResource } from "./useResource";

const unreadable = () => Promise.reject(new Error("unreadable"));

describe("useResource", () => {
  describe("when it is given an owner", () => {
    it("should show a new owner nothing of the one before, from the render it comes in, while its read loads and after it fails", async () => {
      const seen: { owner: string; data: unknown }[] = [];
      const { result, rerender } = renderHook(
        ({ owner, load }: { owner: string; load: () => Promise<string> }) => {
          const read = useResource(load, [owner], undefined, owner);
          seen.push({ owner, data: read.data });
          return read;
        },
        { initialProps: { owner: "a", load: async () => "a's" } },
      );
      await waitFor(() => expect(result.current.data).toBe("a's"));
      rerender({ owner: "b", load: unreadable });
      await waitFor(() => expect(result.current.status).toBe("error"));
      expect(seen.some((s) => s.owner === "b")).toBe(true);
      expect(seen.filter((s) => s.owner === "b" && s.data !== null)).toEqual([]);
    });

    it("should keep the last answer while the same owner's read loads again, and after it fails", async () => {
      let load: () => Promise<string> = async () => "a's";
      const { result } = renderHook(() => useResource(() => load(), [], undefined, "a"));
      await waitFor(() => expect(result.current.data).toBe("a's"));
      let answer!: (value: string) => void;
      load = () => new Promise((resolve) => (answer = resolve));
      act(() => result.current.reload());
      expect(result.current).toMatchObject({ status: "loading", data: "a's" });
      act(() => answer("a's, again"));
      await waitFor(() => expect(result.current.data).toBe("a's, again"));
      load = unreadable;
      act(() => result.current.reload());
      await waitFor(() => expect(result.current.status).toBe("error"));
      expect(result.current.data).toBe("a's, again");
    });

    it("should show the owner's answer again once its read for it answers", async () => {
      const { result, rerender } = renderHook(({ owner }: { owner: string }) => useResource(async () => `${owner}'s`, [owner], undefined, owner), { initialProps: { owner: "a" } });
      await waitFor(() => expect(result.current.data).toBe("a's"));
      rerender({ owner: "b" });
      await waitFor(() => expect(result.current.data).toBe("b's"));
      rerender({ owner: "a" });
      expect(result.current.data).toBeNull();
      await waitFor(() => expect(result.current.data).toBe("a's"));
    });
  });

  describe("when it is given no owner", () => {
    it("should keep the last answer when its reads change, while the new one loads and after it fails", async () => {
      const { result, rerender } = renderHook(({ key, load }: { key: string; load: () => Promise<string> }) => useResource(load, [key]), { initialProps: { key: "x", load: async () => "x's" } });
      await waitFor(() => expect(result.current.data).toBe("x's"));
      rerender({ key: "y", load: unreadable });
      await waitFor(() => expect(result.current.status).toBe("error"));
      expect(result.current.data).toBe("x's");
    });
  });
});
