import { blogAuthorHref, blogCategoryHref, blogPostHref } from "@dcl/one-ui";
import { blogCms } from "@/data/lib/blog/cms";
import { blogCmsUrl } from "@/data/lib/catalyst/bases";
import { fetchDestinations, hiddenFromBrowse } from "@/data/lib/catalyst/places/destinations";
import { fetchSitemapEvents } from "@/data/lib/catalyst/places/events-page";
import { discoveryDocument } from "./discovery.server";
import { placeHref } from "@/data/lib/catalyst/places/place-path";
import { withDeadline } from "@/data/lib/request-deadline";
import { ttlMemo } from "@/data/lib/ttl-memo";
import { eventCanonicalPath } from "./destination-meta";

const sections = ["pages", "blog", "events", "places"] as const;
type Section = typeof sections[number];
type Entry = { path: string; updated?: string };
const pages = [
  "/", "/blog", "/brand", "/content", "/create", "/creator-fund", "/creator-fund-terms",
  "/credits-terms", "/download", "/download/creator-hub", "/ethics", "/events", "/help",
  "/places", "/places/communities", "/press", "/privacy", "/referral-terms", "/rewards-terms",
  "/security", "/terms",
];

async function loadEntries(section: Section, signal: AbortSignal): Promise<Entry[]> {
  if (section === "pages") return pages.map((path) => ({ path }));
  if (section === "blog") {
    const posts = await blogCms().sitemapPosts(signal);
    const categories = new Set(posts.map((post) => post.category));
    const authors = new Set(posts.map((post) => post.author).filter(Boolean));
    return [
      { path: "/blog" },
      ...Array.from(categories, (slug) => ({ path: blogCategoryHref(slug) })),
      ...Array.from(authors, (slug) => ({ path: blogAuthorHref(slug) })),
      ...posts.map(({ category, slug, updated }) => ({ path: blogPostHref(category, slug), updated })),
    ];
  }
  if (section === "events") {
    const events = await fetchSitemapEvents({ signal });
    return events.map((event) => ({ path: eventCanonicalPath(event.id) }));
  }

  // Read up to 1,000 rows from the public feed before filtering, ten pages at most.
  const entries: Entry[] = [];
  const limit = 100;
  for (let offset = 0; offset < 1000; offset += limit) {
    const page = await fetchDestinations({ limit, offset }, { signal });
    for (const place of page.data) {
      if (!hiddenFromBrowse(place)) entries.push({ path: placeHref(place) });
    }
    if ((page.received ?? page.data.length) < limit || offset + limit >= page.total) break;
  }
  return entries;
}

// Share the public paths across crawlers. Resolve the public origin separately on every request.
const cached = ttlMemo({
  ttlMs: 300_000,
  staleMs: 600_000,
  keyOf: (section: Section) => section,
  load: (section: Section) => withDeadline((signal) => loadEntries(section, signal), 15_000),
});

export function resetSitemapCache() {
  cached.reset();
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export async function sitemap(request: Request, section?: Section) {
  const { base, cacheControl } = discoveryDocument(request, 300);
  const enabled = sections.filter((name) => name !== "blog" || blogCmsUrl());
  if (section && !enabled.includes(section)) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const root = section ? "urlset" : "sitemapindex";
  const tag = section ? "url" : "sitemap";
  try {
    const entries: Entry[] = section ? await cached(section) : enabled.map((name) => ({ path: `/sitemap-${name}.xml` }));
    const rows = new Map<string, string>();
    for (const { path, updated } of entries) {
      const loc = xml(base + path);
      const date = updated && Number.isFinite(Date.parse(updated)) ? `<lastmod>${new Date(updated).toISOString()}</lastmod>` : "";
      rows.set(loc, `<${tag}><loc>${loc}</loc>${date}</${tag}>`);
    }
    if (rows.size > 50_000) throw new Error("Sitemap URL limit exceeded");
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...rows.values()].join("\n")}\n</${root}>\n`;
    return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": cacheControl } });
  } catch (error) {
    console.error("Sitemap unavailable", section, error instanceof Error ? error.name : "unknown");
    return new Response("Sitemap temporarily unavailable", { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "60" } });
  }
}
