import { discoveryMiddleware } from "../lib/discovery.server";
import { sitemap } from "../lib/sitemap.server";

export const middleware = [discoveryMiddleware];

export function loader({ request }: { request: Request }) {
  return sitemap(request, "places");
}
