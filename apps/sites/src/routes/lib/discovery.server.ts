import type { MiddlewareFunction } from "react-router";
import { markPublicResponse } from "@/core/lib/telemetry/session";
import { browserCatalystBase } from "@/data/lib/catalyst/bases";

// Even when the origin varies by request, the document contains no visitor data and needs no session.
export const discoveryMiddleware: MiddlewareFunction<Response> = async ({ context }, next) => {
  markPublicResponse(context);
  return next();
};

/** Only the configured public base is independent of the request and safe to share. */
export function discoveryDocument(request: Request, maxAge = 3600) {
  const base = browserCatalystBase();
  if (base) return { base, cacheControl: `public, max-age=${maxAge}` };

  const url = new URL(request.url);
  const scheme = request.headers.get("x-forwarded-proto");
  if (scheme === "https" || scheme === "http") url.protocol = scheme + ":";
  return { base: url.origin, cacheControl: "private, no-store" };
}
