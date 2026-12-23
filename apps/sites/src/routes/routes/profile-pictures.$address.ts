import { profileFaceUrl } from "@/data/lib/auth/profile-face-url";
import { browserCatalystBase } from "@/data/lib/catalyst/bases";
import { ETH_ADDRESS_RE } from "@/data/lib/catalyst/format/address";
import { fetchReferrerProfile } from "@/data/lib/catalyst/landings/referral";
import { withDeadline } from "@/data/lib/request-deadline";
import { discoveryMiddleware } from "../lib/discovery.server";

export const middleware = [discoveryMiddleware];

const placeholder = "/profile-images/event-avatars/default.png";

// Profiles can contain user-supplied URLs. Keep only a node image path, never its origin or query.
function localFace(face: string | null) {
  const value = profileFaceUrl(face ?? undefined, "");
  if (!value || value.startsWith("//") || value.includes("\\")) return placeholder;
  const { pathname, protocol } = new URL(value, "https://node.invalid");
  if (protocol !== "https:" && protocol !== "http:") return placeholder;
  // A valid profile may not have finished rendering. The avatar route substitutes a
  // non-cacheable placeholder on 404 while preserving transient failures.
  const entity = pathname.match(/^\/(?:profile-images\/)?entities\/([a-zA-Z0-9]+)\/face\.png$/);
  if (entity) return `/profile-images/event-avatars/${entity[1]}/face.png`;
  return /^\/content\/contents\/[a-zA-Z0-9]+$/.test(pathname) ? pathname : placeholder;
}

export async function loader({ request, params }: { request: Request; params: { address?: string } }) {
  const address = params.address ?? "";
  let path = placeholder;
  if (ETH_ADDRESS_RE.test(address)) {
    try {
      const profile = await withDeadline(
        (signal) => fetchReferrerProfile(address, { signal, cache: "no-store" }), 5000, request.signal,
      );
      path = localFace(profile.face256);
    } catch {
      request.signal.throwIfAborted();
    }
  }
  return new Response(null, { status: 302, headers: {
    Location: browserCatalystBase() + path,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  } });
}
