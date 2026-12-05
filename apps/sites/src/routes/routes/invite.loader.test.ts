import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/core/lib/telemetry/page-loader", () => ({
  sidLoader: () => ({ sid: "s1", wrap: <T,>(value: T) => value }),
}));
const loadInviteReferral = vi.fn();
vi.mock("@/data/lib/catalyst/landings/referral.server", () => ({
  loadInviteReferral: (...args: unknown[]) => loadInviteReferral(...args),
}));

const flags = vi.hoisted(() => ({ dapps: vi.fn(async (): Promise<Record<string, boolean>> => ({})) }));
vi.mock("@/data/lib/feature-flags.server", () => ({ dappsFlags: () => flags.dapps() }));

import { loader } from "./invite.($referrer)";

const ADDRESS = "0xabcdef0123456789abcdef0123456789abcdef01";

const read = (referrer?: string, signal?: AbortSignal, query = "") =>
  loader({
    request: new Request(`https://site.test/invite${referrer ? `/${referrer}` : ""}${query}`, { signal }),
    context: {},
    params: { referrer },
  } as never);

const status = async (referrer?: string) => {
  try {
    await read(referrer);
  } catch (error) {
    return (error as { init?: { status?: number } }).init?.status;
  }
  return 200;
};

describe("Invite loader", () => {
  beforeEach(() => {
    loadInviteReferral.mockReset();
  });

  describe("when the path names no referrer", () => {
    it("should answer 404 without reading a profile", async () => {
      expect(await status()).toBe(404);
      expect(loadInviteReferral).not.toHaveBeenCalled();
    });
  });

  describe("when the referrer names no wallet", () => {
    it("should answer 404", async () => {
      loadInviteReferral.mockResolvedValue({ referrer: { name: null, address: null } });
      expect(await status("nobody")).toBe(404);
    });
  });

  describe("when the referrer resolves to a wallet", () => {
    it("should return the referrer", async () => {
      const referrer = { name: "Jane", address: ADDRESS };
      loadInviteReferral.mockResolvedValue({ referrer });
      expect(await read("Jane")).toMatchObject({ referrerParam: "Jane", referrer });
    });

    it("should return the same page for any step query, as decentraland.org does", async () => {
      const referrer = { name: "Jane", address: ADDRESS };
      loadInviteReferral.mockResolvedValue({ referrer });
      const page = await read("Jane", undefined, "?step=rewards");
      expect(page).toEqual(await read("Jane"));
      expect(page).not.toHaveProperty("step");
    });
  });

  describe("under the direct-download rollout", () => {
    const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
    const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
    const visit = (userAgent: string) =>
      loader({
        request: new Request(`https://site.test/invite/${ADDRESS}`, { headers: { "user-agent": userAgent } }),
        context: {},
        params: { referrer: ADDRESS },
      } as never);

    beforeEach(() => {
      loadInviteReferral.mockResolvedValue({ referrer: { name: "Jane", address: ADDRESS } });
    });

    it("should send a desktop straight to the download", async () => {
      flags.dapps.mockResolvedValueOnce({ "dapps-invite-direct-download": true });
      expect(await visit(DESKTOP)).toMatchObject({ inviteDirectDownload: true, directDownload: true });
    });

    it("should keep a phone on the sign-in, while still keeping the referrer for the tab", async () => {
      flags.dapps.mockResolvedValueOnce({ "dapps-invite-direct-download": true });
      expect(await visit(PHONE)).toMatchObject({ inviteDirectDownload: true, directDownload: false });
    });

    it("should be off when the flag is off or not read yet", async () => {
      flags.dapps.mockResolvedValueOnce({});
      expect(await visit(DESKTOP)).toMatchObject({ inviteDirectDownload: false, directDownload: false });
    });
  });

  describe("when the lookup fails", () => {
    let logged: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      logged = vi.spyOn(console, "error").mockImplementation(() => {});
      loadInviteReferral.mockRejectedValue(new Error("down"));
    });

    afterEach(() => {
      logged.mockRestore();
    });

    it("should keep the page, with no referrer, and log the failure", async () => {
      expect(await read(ADDRESS)).toMatchObject({ referrerParam: ADDRESS, referrer: null });
      expect(logged).toHaveBeenCalledWith("[invite] referrer lookup failed: down");
    });

    describe("and the request was aborted", () => {
      it("should not log", async () => {
        const aborted = new AbortController();
        aborted.abort();
        expect(await read(ADDRESS, aborted.signal)).toMatchObject({ referrer: null });
        expect(logged).not.toHaveBeenCalled();
      });
    });
  });
});
