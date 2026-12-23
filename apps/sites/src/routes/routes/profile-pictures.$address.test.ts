import { afterEach, describe, expect, it, vi } from "vitest";
import { loader } from "./profile-pictures.$address";

const address = "0x" + "Ab".repeat(20);
const read = (wallet = address) => loader({
  params: { address: wallet },
  request: new Request("https://social.example.org/profile-pictures/" + wallet + "?v=2"),
});
const profile = (face256: string) => Response.json({ avatars: [{ avatar: { snapshots: { face256 } } }] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("profile picture aliases", () => {
  it("resolves the current wallet on each request and keeps both snapshot formats local", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://node.example");
    const fetch = vi.fn().mockResolvedValueOnce(profile("bafyABC"))
      .mockResolvedValueOnce(profile("https://profile-images.decentraland.org/entities/QmNext/face.png"));
    vi.stubGlobal("fetch", fetch);
    const response = await read();
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe("https://node.example/content/contents/bafyABC");
    expect(fetch.mock.calls[0][0]).toContain("/lambdas/profiles/" + address.toLowerCase());
    expect((await read()).headers.get("location")).toBe("https://node.example/profile-images/event-avatars/QmNext/face.png");
  });

  it("keeps only the entity ID from a custom portrait CDN", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://node.example");
    const fetch = vi.fn().mockResolvedValueOnce(profile("https://faces.example/entities/QmLocal/face.png?token=ignored"));
    vi.stubGlobal("fetch", fetch);
    expect((await read()).headers.get("location")).toBe("https://node.example/profile-images/event-avatars/QmLocal/face.png");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back on missing, invalid or unavailable profiles without following user URLs", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ avatars: [] }))
      .mockResolvedValueOnce(profile("https://evil.example/redirect"))
      .mockResolvedValueOnce(profile("//evil.example/content/contents/file"))
      .mockResolvedValueOnce(new Response(null, { status: 404 })).mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetch);
    for (const wallet of ["invalid", ...Array<string>(5).fill(address)]) {
      expect((await read(wallet)).headers.get("location")).toBe("/profile-images/event-avatars/default.png");
    }
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
