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
  if (headers.has("Content-Security-Policy") || headers.has("X-Frame-Options")) return;
  if (new URL(request.url).pathname === "/blog/preview") return;
  for (const [name, value] of Object.entries(SAME_ORIGIN_FRAMES)) headers.set(name, value);
}
