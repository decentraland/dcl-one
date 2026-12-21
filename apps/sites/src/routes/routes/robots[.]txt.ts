import { publicPageUrl } from "@/data/lib/catalyst/bases";

export function loader({ request }: { request: Request }) {
  const index = publicPageUrl(request, "/sitemap.xml");
  return new Response(`User-agent: *\nAllow: /\nSitemap: ${index}\n`, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
