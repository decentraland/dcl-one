import { discoveryDocument, discoveryMiddleware } from "../lib/discovery.server";

export const middleware = [discoveryMiddleware];

export function loader({ request }: { request: Request }) {
  const { base, cacheControl } = discoveryDocument(request);
  const body = `# Decentraland

> Explore a virtual world built by its community. Discover games and live events, meet other people, and create your own places and wearables.

## Explore

- [Events](${base}/events): Live and upcoming events.
- [Places](${base}/places): Destinations in Genesis City and Worlds.
- [Communities](${base}/places/communities): Groups to discover and join.
- [Download](${base}/download): Get the Decentraland app.
- [Help](${base}/help): Support and frequently asked questions.

## News and creation

- [Blog](${base}/blog): Announcements, updates and tutorials.
- [Shop](${base}/shop/overview): Discover wearables, emotes and LAND.
- [Create](${base}/create): Tools and resources for creators.
- [Creator Hub](${base}/download/creator-hub): Download the desktop creation tools.
- [Documentation](${base}/docs/index.md): Documentation in Markdown.
- [Sitemap](${base}/sitemap.xml): Index of public pages, posts, events and places.
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": cacheControl } });
}
