import { createMemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { action, clientAction, loader, shouldRevalidate } from "./discord";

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
    vi.stubEnv("CATALYST_DATABASE_URL", "");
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

  it("redirects aliases before showing the challenge", () => {
    const result = loader({ request: new Request("https://www.node.example/discord") } as never);
    expect((result as Response).headers.get("location")).toBe(base + "/discord");
  });

  it("accepts the public TLS origin behind the gateway on the data route", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "");
    fetch.mockResolvedValueOnce(Response.json({ success: false }));
    const result = await action({ request: new Request("http://node.example/discord.data", {
      method: "POST", headers: { origin: base, "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.2" },
      body: new URLSearchParams({ "captcha-response": "proof" }),
    }) } as never);
    expect(result.init?.status).toBe(422);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves the inline retry after network failure", async () => {
    const serverAction = vi.fn().mockRejectedValue(new TypeError("offline"));
    expect(await clientAction({ serverAction, request: new Request(base) } as never)).toMatchObject({ data: { invite: null }, init: { status: 503 } });
    const rootLoader = vi.fn().mockRejectedValue(new TypeError("offline"));
    const router = createMemoryRouter([{
      id: "root", loader: rootLoader,
      children: [{
        id: "discord", path: "discord", shouldRevalidate,
        action: ({ request }) => clientAction({ serverAction, request } as never),
      }],
    }], { initialEntries: ["/discord"], hydrationData: { loaderData: { root: {} } } });
    try {
      await router.fetch("invite", "discord", "/discord", { formMethod: "POST", formData: new FormData() });
      expect(serverAction).toHaveBeenCalledTimes(2);
      expect(rootLoader).not.toHaveBeenCalled();
      expect(router.state.errors).toBeNull();
    } finally {
      router.dispose();
    }
  });

  it("shares one verification budget across document and data submissions", async () => {
    const submit = (path: string) => action({ request: new Request(base + path, {
      method: "POST", headers: { origin: base, "x-forwarded-for": "192.0.2.4" },
      body: new URLSearchParams({ "captcha-response": "proof" }),
    }) } as never);
    fetch.mockImplementation(async () => Response.json({ success: false }));
    for (let i = 0; i < 5; i++) expect((await submit("/discord")).init?.status).toBe(422);
    expect(await submit("/discord.data")).toMatchObject({ data: { limited: true }, init: { status: 429 } });
    expect(fetch).toHaveBeenCalledTimes(5);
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
    expect((await post()).data).toEqual({ invite: null, limited: false });
  });
});
