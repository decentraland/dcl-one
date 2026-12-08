
import type { MiddlewareFunction } from "react-router";

import { markPublicResponse } from "@/core/lib/telemetry/session";
import { browserCatalystBase, processEnv, type BaseEnv } from "@/data/lib/catalyst/bases";

/**
 * A shared cache keeps the document 60 s, so a flag change reaches visitors soon. A browser keeps none, so a deploy's
 * purge reaches it at once.
 */
export const SHARED_CART_CACHE_CONTROL = "public, max-age=0, s-maxage=60";

export const SHARED_CART_CDN_CACHE_CONTROL = "max-age=60, stale-while-revalidate=300";

export const SHARED_CART_VARY = "Sec-Fetch-Dest";

/**
 * The document's own address must not come from request headers, or one request would set it for every visitor: it
 * needs PUBLIC_CATALYST_URL.
 */
export function sharedCartEnabled(env: BaseEnv = processEnv()): boolean {
  return env.SHOP_CART_SHARED_CACHE?.trim() === "true" && browserCatalystBase(env) !== "";
}

/**
 * Only a top-level navigation gets the shared document; `.data` reads, frames and clients without fetch metadata keep
 * the private one.
 */
function sharesDocument(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (new URL(request.url).pathname.endsWith(".data")) return false;
  return request.headers.get("sec-fetch-dest") === "document";
}

export const sharedCartMiddleware: MiddlewareFunction<Response> = async ({ request, context }, next) => {
  if (!sharedCartEnabled() || !sharesDocument(request)) return next();
  markPublicResponse(context);
  const response = await next();
  if (response.status !== 200 || !response.headers.get("Content-Type")?.startsWith("text/html")) return response;
  response.headers.set("Cache-Control", SHARED_CART_CACHE_CONTROL);
  response.headers.set("CDN-Cache-Control", SHARED_CART_CDN_CACHE_CONTROL);
  response.headers.set("Vary", SHARED_CART_VARY);
  return response;
};
