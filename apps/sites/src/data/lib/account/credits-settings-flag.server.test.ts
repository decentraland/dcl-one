import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetDappsFlags } from "../feature-flags.server";
import { ACCOUNT_CREDITS_SETTINGS, creditsSettingsEnabled } from "./credits-settings-flag.server";

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  resetDappsFlags();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("creditsSettingsEnabled", () => {
  describe("when the flags service says the flag is on", () => {
    beforeEach(() => {
      answer({ flags: { [ACCOUNT_CREDITS_SETTINGS]: true }, variants: {} });
    });

    it("should offer Credits Settings", async () => {
      await expect(creditsSettingsEnabled()).resolves.toBe(true);
    });
  });

  describe("when the flags service says the flag is off", () => {
    beforeEach(() => {
      answer({ flags: { [ACCOUNT_CREDITS_SETTINGS]: false }, variants: {} });
    });

    it("should hide Credits Settings", async () => {
      await expect(creditsSettingsEnabled()).resolves.toBe(false);
    });
  });

  describe("when the flags service does not list the flag", () => {
    beforeEach(() => {
      answer({ flags: { "dapps-another-flag": true }, variants: {} });
    });

    it("should hide Credits Settings", async () => {
      await expect(creditsSettingsEnabled()).resolves.toBe(false);
    });
  });

  describe("when the flags service fails", () => {
    beforeEach(() => {
      answer({}, 503);
    });

    it("should hide Credits Settings", async () => {
      await expect(creditsSettingsEnabled()).resolves.toBe(false);
    });
  });
});
