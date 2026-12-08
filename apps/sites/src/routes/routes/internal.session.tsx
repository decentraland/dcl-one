import { sitesSegmentPublicConfig } from "@/core/lib/telemetry/public-config.server";
import { ownedSessionCookies, readVerifiedWallet, requestSession } from "@/core/lib/telemetry/session";

import type { Route } from "./+types/internal.session";

export function loader({ request, context }: Route.LoaderArgs) {
  const session = requestSession(request, context);
  const headers = new Headers({ "Cache-Control": "no-store, private" });
  for (const [name, value] of ownedSessionCookies(request, session) ?? []) headers.append(name, value);
  return Response.json({ sid: session.sid, userId: readVerifiedWallet(request), ...sitesSegmentPublicConfig() }, { headers });
}
