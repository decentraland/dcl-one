import { afterEach, describe, expect, it, vi } from "vitest";

import { SendLockUnavailableError, webSendLock } from "./lock";

describe("webSendLock", () => {
  afterEach(() => vi.unstubAllGlobals());

  describe("when the browser has Web Locks", () => {
    it("should hold the account's own exclusive lock around the run", async () => {
      const request = vi.fn((_name: string, _opts: unknown, run: () => Promise<unknown>) => run());
      vi.stubGlobal("navigator", { locks: { request } });
      await expect(webSendLock(`0x${"AB".repeat(20)}`, async () => 7)).resolves.toBe(7);
      expect(request).toHaveBeenCalledWith(`dcl:shop:eth-send:0x${"ab".repeat(20)}`, { mode: "exclusive" }, expect.any(Function));
    });
  });

  describe("when the browser has no Web Locks", () => {
    it("should refuse, running nothing", async () => {
      vi.stubGlobal("navigator", {});
      const run = vi.fn(async () => 7);
      await expect(webSendLock(`0x${"ab".repeat(20)}`, run)).rejects.toBeInstanceOf(SendLockUnavailableError);
      expect(run).not.toHaveBeenCalled();
    });
  });
});
