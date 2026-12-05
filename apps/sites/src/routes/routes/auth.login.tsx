import { useLoaderData } from "react-router";

import { signInReferrer } from "@/core/lib/referrer";
import { onboardingToExplorer, signInLayoutVariant } from "@/data/lib/auth/sign-in-flags.server";
import { daoPeerUrl, nodeAbout } from "@/data/lib/catalyst/node-network.server";
import LoginPage from "@/features/auth/login/LoginPage";
import { isNewUserLink, requestedOption } from "@/features/auth/login/options";

import { resolveAuthApiUrl } from "../lib/auth-deeplink";

import type { Route } from "./+types/auth.login";

export function meta(_args: Route.MetaArgs) {
  return [{ title: "Decentraland | Authorization" }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const [layoutVariant, onboarding, about] = await Promise.all([signInLayoutVariant(), onboardingToExplorer(), nodeAbout()]);
  return {
    redirectTo: url.searchParams.get("redirectTo"),
    // an invite's referrer (`/invite/:referrer` sends it), carried to the profile setup that registers it
    referrer: signInReferrer(url.searchParams),
    onboardingToExplorer: onboarding,
    // the Decentraland peer of this node's network, which holds profiles this node may not
    daoPeer: daoPeerUrl(about?.networkId),
    // the method the player already picked in the Explorer, started at once
    loginMethod: requestedOption(url.searchParams.get("loginMethod")),
    walletSwitch: url.searchParams.get("walletSwitch") === "1",
    // a link for someone without an account yet (`?newUser` and its spellings): the page asks them to create one
    newUser: isNewUserLink(url.searchParams),
    layoutVariant,
    // Magic's publishable key: public by design, but deployment configuration, so it comes from the environment.
    magicApiKey: process.env.MAGIC_API_KEY || null,
    // the sign-in relay, whose clock a new session's is checked against
    authApiUrl: resolveAuthApiUrl(process.env.AUTH_API_URL, url.host),
  };
}

export default function AuthLoginRoute() {
  const { redirectTo, referrer, onboardingToExplorer, daoPeer, layoutVariant, magicApiKey, loginMethod, walletSwitch, newUser, authApiUrl } = useLoaderData<typeof loader>();
  return (
    <LoginPage
      redirectTo={redirectTo}
      referrer={referrer}
      onboardingToExplorer={onboardingToExplorer}
      daoPeer={daoPeer}
      layoutVariant={layoutVariant}
      magicApiKey={magicApiKey}
      loginMethod={loginMethod}
      walletSwitch={walletSwitch}
      newUser={newUser}
      authApiUrl={authApiUrl}
    />
  );
}
