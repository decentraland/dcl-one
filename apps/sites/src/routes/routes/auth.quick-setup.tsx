import { useLoaderData } from "react-router";

import { parseReferrer } from "@/core/lib/referrer";
import { daoPeerUrl, nodeAbout } from "@/data/lib/catalyst/node-network.server";
import { QuickSetupPage } from "@/pages/auth/QuickSetupPage";

import { NO_FRAMES } from "../lib/auth-framing";

import type { Route } from "./+types/auth.quick-setup";

export function meta(_args: Route.MetaArgs) {
  return [{ title: "Decentraland | Set up your profile" }, { name: "robots", content: "noindex" }];
}

/** Never cached, since the page reads the visitor's own session, and never framed, since it deploys the profile. */
export function headers(): Record<string, string> {
  return { "Cache-Control": "no-store", ...NO_FRAMES };
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return {
    // the Decentraland peer of the node's network, which holds every account's profile and the default looks there;
    // none while the node can't tell its network
    daoPeer: daoPeerUrl((await nodeAbout())?.networkId),
    redirectTo: url.searchParams.get("redirectTo"),
    // the invite's referrer the sign-in carried: registered when the page opens, marked signed up once the profile is
    // deployed
    referrer: parseReferrer(url.searchParams.get("referrer")),
  };
}

export default function AuthQuickSetupRoute() {
  const { redirectTo, referrer, daoPeer } = useLoaderData<typeof loader>();
  return <QuickSetupPage redirectTo={redirectTo} referrer={referrer} daoPeer={daoPeer} />;
}
