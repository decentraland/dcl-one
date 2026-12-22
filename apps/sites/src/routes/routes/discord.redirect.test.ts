import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { action, loader } from "./discord";

const base = "https://node.example";
const load = () => loader({ request: new Request(base + "/discord") } as never);
const post = (token = "proof", origin = base) => action({
  request: new Request(base + "/discord", {
    method: "POST", headers: { origin }, body: new URLSearchParams({ "captcha-response": token }),
  }),
} as never);

describe("/discord", () => {
  const fetch = vi.fn();

  beforeEach(() => {
    vi.stubEnv("PUBLIC_CATALYST_URL", base);
    vi.stubEnv("HCAPTCHA_SITEKEY", "public");
    vi.stubEnv("HCAPTCHA_SECRET", "private");
    vi.stubEnv("DISCORD_BOT_TOKEN", "test-token");
    vi.stubEnv("DISCORD_INVITE_CHANNEL_ID", "123456789012345678");
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    fetch.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("preserves the public handoff without credentials and avoids a redirect loop on the destination", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "");
    expect((load() as Response).headers.get("Location")).toBe("https://dcl.gg/discord");
    expect((await post()).init?.status).toBe(503);
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://decentraland.org");
    expect(load()).toEqual({ sitekey: null });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exposes only the site key and issues one short-lived invite after verification", async () => {
    expect(load()).toEqual({ sitekey: "public" });
    fetch.mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(Response.json({ code: "abc-123" }));
    const result = await post();
    expect(result.data.invite).toBe("https://discord.com/invite/abc-123");
    expect(new Headers(result.init?.headers).get("Cache-Control")).toContain("no-store");
    expect(fetch.mock.calls[0][0]).toBe("https://api.hcaptcha.com/siteverify");
    expect(Object.fromEntries(fetch.mock.calls[0][1].body)).toEqual({ response: "proof", sitekey: "public", secret: "private" });
    expect(fetch.mock.calls[1][0]).toBe("https://discord.com/api/v10/channels/123456789012345678/invites");
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bot test-token");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ unique: true, max_age: 600, max_uses: 1 });
  });

  it("rejects empty, oversized and cross-origin submissions before contacting a provider", async () => {
    expect((await post("")).init?.status).toBe(400);
    expect((await post("a".repeat(17000))).init?.status).toBe(400);
    expect((await post("proof", "https://other.example")).init?.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never calls Discord for a failed captcha", async () => {
    fetch.mockResolvedValueOnce(Response.json({ success: false }));
    expect((await post()).data.invite).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not expose errors or unsafe invite URLs", async () => {
    fetch.mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(Response.json({ code: "../admin" }));
    expect((await post()).data.invite).toBeNull();
    fetch.mockRejectedValueOnce(new Error("provider unavailable"));
    expect((await post()).data).toEqual({ invite: null });
  });
});
