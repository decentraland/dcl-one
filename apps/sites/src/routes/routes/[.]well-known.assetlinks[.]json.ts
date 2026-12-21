import { association } from "../lib/mobile-links/association.server";

export function loader({ request }: { request: Request }) {
  return association(request, "android");
}
