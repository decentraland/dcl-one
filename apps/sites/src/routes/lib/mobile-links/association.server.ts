// Public Android signing fingerprints and Apple app IDs from decentraland/sites@014ed01 public/.well-known.
import android from "./assetlinks.json";
import apple from "./apple-app-site-association.json";

export function association(request: Request, platform: "android" | "apple") {
  const host = process.env.MOBILE_APP_LINKS_HOST?.trim().toLowerCase() || "decentraland.org";
  if (new URL(request.url).hostname !== host) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return Response.json(platform === "android" ? android : apple, {
    headers: { "Cache-Control": "public, max-age=3600" },
  });
}
