import { afterEach, describe, expect, it, vi } from "vitest";
import { CMS_POSTS, installFakeCms, requestedUrls } from "@/data/lib/blog/cms.test-utils";
import { loader as guide } from "../routes/llms[.]txt";
import { sitemap } from "./sitemap.server";

const api = vi.hoisted(() => ({ events: vi.fn(), places: vi.fn() }));
vi.mock("@/data/lib/catalyst/places/events", () => ({ fetchEvents: api.events }));
vi.mock("@/data/lib/catalyst/places/destinations", () => ({ fetchDestinations: api.places }));

const request = new Request("https://sites.example/sitemap.xml?ignored=yes");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public discovery", () => {
  it("should point the guide and all four sitemaps at the public site", async () => {
    vi.stubEnv("PUBLIC_CATALYST_URL", "https://public.example/");
    const index = await sitemap(request);
    expect(index.headers.get("content-type")).toContain("application/xml");
    const xml = await index.text();
    for (const section of ["pages", "blog", "events", "places"]) {
      expect(xml).toContain(`<loc>https://public.example/sitemap-${section}.xml</loc>`);
    }
    expect(await guide({ request }).text()).toContain("(https://public.example/sitemap.xml)");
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
    const fetch = installFakeCms(undefined, { posts: () => posts });
    const xml = await (await sitemap(request, "blog")).text();
    expect(xml).toContain("/blog/author/jane-doe</loc>");
    expect(xml).toContain("/blog/platform/post-100</loc><lastmod>2026-01-01T00:00:00.000Z</lastmod>");
    expect(requestedUrls(fetch).some((url) => url.includes("/assets/"))).toBe(false);
  });

  it("should deduplicate canonical world and parcel links across pages", async () => {
    const world = { world: true, world_name: "Club.dcl.eth" };
    api.places.mockResolvedValueOnce({ data: [world], received: 100, total: 102 })
      .mockResolvedValueOnce({ data: [world, { id: "place-id", world: false }], total: 102 });
    const xml = await (await sitemap(request, "places")).text();
    expect(xml.match(/<loc>/g)).toHaveLength(2);
    expect(xml).toContain("/places/world/club.dcl.eth</loc>");
    expect(xml).toContain("/places/place-id</loc>");
    expect(api.places.mock.calls[1][0].offset).toBe(100);
  });

  it("should discard a failed response and retry without publishing hidden events", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api.events.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: [
      { id: "public", approved: true }, { id: "rejected", approved: true, rejected: true },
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
