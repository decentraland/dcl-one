import { discoveryDocument, discoveryMiddleware } from "../lib/discovery.server";

export const middleware = [discoveryMiddleware];

// /shop/ redirects to the overview. Only list the two canonical public catalog pages.
const paths = ["/shop/overview", "/shop/items"];

export function loader({ request }: { request: Request }) {
  const { base, cacheControl } = discoveryDocument(request);
  const entries = paths.map((path) => {
    const address = new URL(base + path).href.replaceAll("&", "&amp;");
    return `  <url><loc>${address}</loc></url>`;
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`;
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": cacheControl },
  });
}
