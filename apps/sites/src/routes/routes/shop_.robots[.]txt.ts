import { discoveryDocument, discoveryMiddleware } from "../lib/discovery.server";

export const middleware = [discoveryMiddleware];

export function loader({ request }: { request: Request }) {
  const { base, cacheControl } = discoveryDocument(request);
  const sitemap = `${base}/shop/sitemap.xml`;
  return new Response(`User-agent: *\nAllow: /\nSitemap: ${sitemap}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": cacheControl },
  });
}
