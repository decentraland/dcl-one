import { afterEach, describe, expect, it, vi } from "vitest";
import { CMS_POSTS, installFakeCms, requestedUrls } from "@/data/lib/blog/cms.test-utils";
import { loader as guide } from "../routes/llms[.]txt";
import { loader as robots } from "../routes/robots[.]txt";
import { loader as shopRobots } from "../routes/shop_.robots[.]txt";
import { loader as shopMap } from "../routes/shop_.sitemap[.]xml";
import { resetSitemapCache, sitemap } from "./sitemap.server";

const api = vi.hoisted(() => ({ events: vi.fn(), places: vi.fn() }));
vi.mock("@/data/lib/catalyst/places/events", () => ({ fetchEvents: api.events }));
vi.mock("@/data/lib/catalyst/places/destinations", async (original) => ({
  ...await original<typeof import("@/data/lib/catalyst/places/destinations")>(),
  fetchDestinations: api.places,
}));

const request = new Request("https://sites.example/sitemap.xml?ignored=yes");
afterEach(() => {
  resetSitemapCache();
  api.events.mockReset();
  api.places.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public discovery", () => {
  it("should point the guide and all four sitemaps at the public site", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://public.example/");
    vi.stubEnv("BLOG_CMS_URL", "https://cms.example");
    const index = await sitemap(request);
    expect(index.headers.get("cache-control")).toBe("public, max-age=300");
    expect(index.headers.get("content-type")).toContain("application/xml");
    const xml = await index.text();
    for (const section of ["pages", "blog", "events", "places"]) {
      expect(xml).toContain(`<loc>https://public.example/sitemap-${section}.xml</loc>`);
    }
    expect(await guide({ request }).text()).toContain("(https://public.example/sitemap.xml)");
  });

  it.each([
    ["", "https://proxy.example:8123", "private, no-store"],
    ["https://canonical.example", "https://canonical.example", "public, max-age="],
  ])("should serve proxied HTTPS documents with the correct cache policy for %s", async (base, expected, policy) => {
    vi.stubEnv("PUBLIC_CATALYST_URL", base);
    const request = new Request("http://proxy.example:8123/", { headers: { "x-forwarded-proto": "https" } });
    for (const response of [robots({ request }), guide({ request }), shopRobots({ request }), shopMap({ request }),
      await sitemap(request), await sitemap(request, "pages")]) {
      expect(response.headers.get("cache-control")).toContain(policy);
      const body = await response.text();
      expect(body).toContain(expected + "/");
      if (base) expect(body).not.toContain("proxy.example");
    }
  });

  it("should omit an unconfigured blog without trying to read it", async () => {
    vi.stubEnv("BLOG_CMS_URL", "");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await (await sitemap(request)).text()).not.toContain("sitemap-blog.xml");
    expect((await sitemap(request, "blog")).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("should escape XML special characters", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://example.org/a&b'c");
    expect(await (await sitemap(request)).text()).toContain("/a&amp;b&apos;c/sitemap-pages.xml");
  });

  it("should share paths but resolve the origin per request", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "");
    expect(await (await sitemap(request, "pages")).text()).toContain("https://sites.example/places/communities");
    const other = await sitemap(new Request("https://other.example/"), "pages");
    expect(await other.text()).not.toContain("sites.example");
  });

  it("should page through published posts without fetching their pictures", async () => {
    const first = CMS_POSTS[0]!;
    const posts = Array.from({ length: 101 }, (_, i) => ({
      sys: { id: String(i), updatedAt: "2026-01-01T00:00:00Z" },
      fields: { ...first.fields, id: `post-${i}` },
    }));
    const fetch = installFakeCms(undefined, {
      fail: (url) => {
        if (!url.pathname.endsWith("/posts")) return undefined;
        const skip = Number(url.searchParams.get("skip"));
        const items = [null, ...posts];
        return Response.json({ items: items.slice(skip, skip + 100), total: items.length });
      },
    });
    const xml = await (await sitemap(request, "blog")).text();
    expect(xml).not.toContain("/blog/announcements");
    expect(xml).not.toContain("/blog/author/sam");
    expect(xml).toContain("/blog/author/jane-doe</loc>");
    expect(xml).toContain("/blog/platform/post-100</loc><lastmod>2026-01-01T00:00:00.000Z</lastmod>");
    expect(requestedUrls(fetch).some((url) => url.includes("/assets/"))).toBe(false);
  });

  it("should stop on an empty CMS page even if the reported total is stale", async () => {
    const fetch = installFakeCms(undefined, { fail: (url) => url.pathname.endsWith("/posts")
      ? Response.json({ items: [], total: 120 }) : undefined });
    expect((await sitemap(request, "blog")).status).toBe(200);
    expect(requestedUrls(fetch).filter((url) => url.includes("/posts"))).toHaveLength(1);
  });

  it("should fail closed on a CMS that never reaches its reported total", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = installFakeCms(undefined, { fail: (url) => url.pathname.endsWith("/posts")
      ? Response.json({ items: [null], total: 100_000 }) : undefined });
    const response = await sitemap(request, "blog");
    expect(response.status).toBe(503);
    expect(requestedUrls(fetch).filter((url) => url.includes("/posts"))).toHaveLength(500);
  });

  it("should refuse an incomplete event crawl after ten full pages", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api.events.mockResolvedValue({ data: [{ id: "live" }], received: 100 });
    expect((await sitemap(request, "events")).status).toBe(503);
    expect(api.events).toHaveBeenCalledTimes(10);
    expect(api.events.mock.calls[1][0].offset).toBe(95);
  });

  it("should limit a large places feed to ten reads", async () => {
    api.places.mockResolvedValue({ data: [], received: 100, total: 1500 });
    await sitemap(request, "places");
    expect(api.places).toHaveBeenCalledTimes(10);
  });

  it("should deduplicate canonical world and parcel links across pages", async () => {
    const world = { owner: "owner", image: "https://example.org/a.png", world: true, world_name: "Club.dcl.eth" };
    api.places.mockResolvedValueOnce({ data: [world, { title: "Road at 1,1", categories: [] }, { title: "Empty" }], received: 100, total: 102 })
      .mockResolvedValueOnce({ data: [world, { ...world, id: "place-id", world: false }], total: 102 });
    const xml = await (await sitemap(request, "places")).text();
    expect(xml.match(/<loc>/g)).toHaveLength(2);
    expect(xml).toContain("/places/world/club.dcl.eth</loc>");
    expect(xml).toContain("/places/place-id</loc>");
    expect(api.places.mock.calls[1][0].offset).toBe(100);
  });

  it("should discard a failed response and retry without publishing hidden events", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api.events.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: [
      { id: "public" }, { id: "rejected", approved: true, rejected: true },
      { id: "pending", approved: false }, { id: "deleted", approved: true, deleted_by_admin: true },
    ] });
    const failed = await sitemap(request, "events");
    expect(failed.status).toBe(503);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    const xml = await (await sitemap(request, "events")).text();
    expect(xml.match(/<loc>/g)).toHaveLength(1);
    expect(xml).toContain("/events?id=public</loc>");
  });
});
