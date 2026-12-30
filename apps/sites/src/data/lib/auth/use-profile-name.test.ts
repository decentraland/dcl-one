// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook as render, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchProfile } = vi.hoisted(() => ({ fetchProfile: vi.fn() }));
vi.mock("../catalyst/social/profile", () => ({ fetchProfile }));

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import { renameProfileIdentity, useProfileIdentity } from "./use-profile-name";

let queries: QueryClient;
beforeEach(() => void (queries = new QueryClient(QUERY_CLIENT_CONFIG)));
/** Over the page's query client, fresh for each test. */
const renderHook = <Result, Props>(hook: (props: Props) => Result, options: { initialProps?: Props } = {}) =>
  render(hook, { ...options, wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queries }, children) });

const ADDRESS = "0x00000000000000000000000000000000000000aa";
const FACE = "https://profile-images.decentraland.org/entities/bafyface/face.png";
const BODY = "https://profile-images.decentraland.org/entities/bafyface/body.png";

const avatar = (overrides: Record<string, unknown> = {}) => ({
  name: "Ada",
  hasClaimedName: true,
  ethAddress: ADDRESS,
  avatar: { snapshots: { face256: FACE, body: BODY } },
  ...overrides,
});

/** Lets the hook settle the profile read it started. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

const EMPTY = { name: "", avatarUrl: "", bodyUrl: "", avatarColor: "" };

afterEach(() => {
  vi.resetAllMocks();
});

describe("useProfileIdentity", () => {
  describe("when the signed-in profile has an avatar", () => {
    it("should return its name, face, body and avatar colour", async () => {
      fetchProfile.mockResolvedValue(avatar());
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(result.current.name).toBe("Ada"));
      expect(result.current.avatarUrl).toMatch(/\/profile-images\/entities\/bafyface\/face\.png$/);
      expect(result.current.bodyUrl).toMatch(/\/profile-images\/entities\/bafyface\/body\.png$/);
      expect(result.current.avatarColor).not.toBe("");
    });
  });

  describe("when the profile has no snapshots", () => {
    it("should return the name without an avatar, so the header keeps the Decentraland mark", async () => {
      fetchProfile.mockResolvedValue(avatar({ avatar: {} }));
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(result.current.name).toBe("Ada"));
      expect(result.current.avatarUrl).toBe("");
      expect(result.current.bodyUrl).toBe("");
    });
  });

  describe("when the account has no profile", () => {
    it("should stay empty", async () => {
      fetchProfile.mockResolvedValue(null);
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(fetchProfile).toHaveBeenCalledWith(ADDRESS, expect.anything()));
      await settle();
      expect(result.current).toEqual(EMPTY);
    });
  });

  describe("when the profile read fails", () => {
    it("should stay empty", async () => {
      fetchProfile.mockRejectedValue(new Error("Profile returned 502"));
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(fetchProfile).toHaveBeenCalledWith(ADDRESS, expect.anything()));
      await settle();
      expect(result.current).toEqual(EMPTY);
    });
  });

  describe("when the node answers with another account's profile", () => {
    it("should not show that account's name or avatar", async () => {
      fetchProfile.mockResolvedValue(avatar({ ethAddress: "0x00000000000000000000000000000000000000bb" }));
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(fetchProfile).toHaveBeenCalledWith(ADDRESS, expect.anything()));
      await settle();
      expect(result.current).toEqual(EMPTY);
    });
  });

  describe("when the visitor is signed out", () => {
    it("should not read a profile", () => {
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, false));
      expect(fetchProfile).not.toHaveBeenCalled();
      expect(result.current).toEqual(EMPTY);
    });
  });

  describe("when the account changes", () => {
    it("should not keep the previous account's identity", async () => {
      fetchProfile.mockResolvedValueOnce(avatar());
      const { result, rerender } = renderHook(({ address }) => useProfileIdentity(address, true), {
        initialProps: { address: ADDRESS },
      });
      await waitFor(() => expect(result.current.name).toBe("Ada"));
      fetchProfile.mockReturnValueOnce(new Promise(() => {}));
      rerender({ address: "0x00000000000000000000000000000000000000cc" });
      expect(result.current).toEqual(EMPTY);
    });
  });

  describe("when the account's profile takes a NAME", () => {
    it("should show it at once, without another read", async () => {
      fetchProfile.mockResolvedValue(avatar({ name: "Ada#1234", hasClaimedName: false }));
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(result.current.name).toBe("Ada#1234"));
      const { avatarUrl } = result.current;
      await act(() => renameProfileIdentity(queries, ADDRESS.toUpperCase().replace("0X", "0x"), "Nacho"));
      await waitFor(() => expect(result.current.name).toBe("Nacho"));
      expect(result.current.avatarUrl).toBe(avatarUrl);
      expect(fetchProfile).toHaveBeenCalledOnce();
    });

    it("should read it again when the first read was still on its way", async () => {
      fetchProfile.mockReturnValueOnce(new Promise(() => {}));
      const { result } = renderHook(() => useProfileIdentity(ADDRESS, true));
      await waitFor(() => expect(fetchProfile).toHaveBeenCalledOnce());
      fetchProfile.mockResolvedValue(avatar({ name: "Nacho" }));
      await act(() => renameProfileIdentity(queries, ADDRESS, "Nacho"));
      await waitFor(() => expect(result.current.name).toBe("Nacho"));
    });
  });
});
