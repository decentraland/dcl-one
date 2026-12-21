import { sitemap } from "../lib/sitemap.server";

export function loader({ request }: { request: Request }) {
  return sitemap(request, "places");
}
