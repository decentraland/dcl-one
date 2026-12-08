import { useLoaderData } from "react-router";

import { signInLayoutVariant } from "@/data/lib/auth/sign-in-flags.server";
import LoginPage from "@/features/auth/login/LoginPage";
import { isNewUserLink, requestedOption } from "@/features/auth/login/options";

import { resolveAuthApiUrl } from "../lib/auth-deeplink";

import type { Route } from "./+types/auth.login";

export function meta(_args: Route.MetaArgs) {
  return [{ title: "Decentraland | Authorization" }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return {
    redirectTo: url.searchParams.get("redirectTo"),
    loginMethod: requestedOption(url.searchParams.get("loginMethod")),
    walletSwitch: url.searchParams.get("walletSwitch") === "1",
    newUser: isNewUserLink(url.searchParams),
    layoutVariant: await signInLayoutVariant(),
    magicApiKey: process.env.MAGIC_API_KEY || null,
    authApiUrl: resolveAuthApiUrl(process.env.AUTH_API_URL, url.host),
  };
}

export default function AuthLoginRoute() {
  const { redirectTo, layoutVariant, magicApiKey, loginMethod, walletSwitch, newUser, authApiUrl } = useLoaderData<typeof loader>();
  return (
    <LoginPage
      redirectTo={redirectTo}
      layoutVariant={layoutVariant}
      magicApiKey={magicApiKey}
      loginMethod={loginMethod}
      walletSwitch={walletSwitch}
      newUser={newUser}
      authApiUrl={authApiUrl}
    />
  );
}
