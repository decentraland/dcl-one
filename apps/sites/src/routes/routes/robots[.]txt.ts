import { discoveryDocument, discoveryMiddleware } from "../lib/discovery.server";

export const middleware = [discoveryMiddleware];

export function loader({ request }: { request: Request }) {
  const { base, cacheControl } = discoveryDocument(request);
  const index = `${base}/sitemap.xml`;
  return new Response(`User-agent: *\nAllow: /\nSitemap: ${index}\n`, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}
