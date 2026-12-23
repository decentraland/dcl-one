import { SAME_ORIGIN_FRAMES } from "./play-framing";

/**
 * The Explorer's Create panel frames the site inside /play, which is cross-origin isolated (COEP
 * credentialless); a browser renders a document framed there only if it declares COEP as well.
 * Same-origin frames get it; top-level pages and other sites' frames are unchanged.
 */
export function applyFrameIsolation(request: Request, headers: Headers): void {
  headers.append("Vary", "Sec-Fetch-Dest, Sec-Fetch-Site");
  if (request.headers.get("sec-fetch-dest") === "iframe" && request.headers.get("sec-fetch-site") === "same-origin") {
    headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  }
}

/**
 * Who may frame a page that names no rule of its own: only this origin (the Explorer's Create panel frames the
 * site inside /play). A route that sets its own rule (/play, /auth/*) keeps it. /blog/preview keeps answering
 * without one, since the CMS may show its drafts in a frame of its own.
 */
export function applyDefaultFraming(request: Request, headers: Headers): void {
  if (headers.has("X-Frame-Options") || /(^|[;,])\s*frame-ancestors\b/i.test(headers.get("Content-Security-Policy") ?? "")) {
    return;
  }
  // The router matches paths case-insensitively and with a trailing slash, so the exemption does too.
  if (/^\/blog\/preview\/?$/i.test(new URL(request.url).pathname)) return;
  // A policy of the route's own without frame-ancestors stays: a second policy is enforced beside it.
  headers.append("Content-Security-Policy", SAME_ORIGIN_FRAMES["Content-Security-Policy"]);
  headers.set("X-Frame-Options", SAME_ORIGIN_FRAMES["X-Frame-Options"]);
}
