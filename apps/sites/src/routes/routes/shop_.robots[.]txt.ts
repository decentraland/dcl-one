import { publicPageUrl } from "@/data/lib/catalyst/bases";

export function loader({ request }: { request: Request }) {
  const sitemap = publicPageUrl(request, "/shop/sitemap.xml");
  return new Response(`User-agent: *\nAllow: /\nSitemap: ${sitemap}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}
