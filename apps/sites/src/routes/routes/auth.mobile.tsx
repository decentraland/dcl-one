import { useEffect, useState } from "react";
import { useLoaderData } from "react-router";

import { signInLayoutVariant } from "@/data/lib/auth/sign-in-flags.server";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { t } from "@/features/auth/login/copy";
import LoginPage from "@/features/auth/login/LoginPage";
import type { ConnectionOption } from "@/features/auth/login/options";
import { useAuthTracker, type LoginType } from "@/features/auth/telemetry";
import {
  MALFORMED_MOBILE_LINK,
  MOBILE_IDENTITY_MS,
  mobilePath,
  mobileProvider,
  mobileSignInFrom,
} from "@/features/auth/mobile/mobile-flow";
import type { TestAuthConfig } from "@/features/auth/mobile/test-auth";

import { resolveAuthApiUrl } from "../lib/auth-deeplink";
import styles from "../lib/auth-mobile.module.css";
import { MobileHandoff } from "../lib/auth-mobile-handoff";

import type { Route } from "./+types/auth.mobile";

const DEFAULT_TEST_AUTH_EMAIL_DOMAIN = "dclregenesislabs.xyz";
const MOBILE_BFF_BY_DOMAIN: [string, string][] = [
  ["decentraland.org", "https://mobile-bff.decentraland.org"],
  ["decentraland.zone", "https://mobile-bff.decentraland.zone"],
  ["decentraland.today", "https://mobile-bff.decentraland.today"],
];

export function mobileBffFor(host: string, configured: string | undefined): string | null {
  const explicit = (configured ?? "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const name = host.toLowerCase().replace(/:\d+$/, "");
  const match = MOBILE_BFF_BY_DOMAIN.find(([domain]) => name === domain || name.endsWith(`.${domain}`));
  return match ? match[1] : null;
}

export function meta(_args: Route.MetaArgs) {
  return [{ title: "Decentraland | Authorization" }];
}

export function headers(): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
  };
}

function testAuthFor(host: string): TestAuthConfig | null {
  const bffUrl = mobileBffFor(host, process.env.MOBILE_BFF_URL);
  return bffUrl ? { emailDomain: process.env.TEST_AUTH_EMAIL_DOMAIN || DEFAULT_TEST_AUTH_EMAIL_DOMAIN, bffUrl } : null;
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return {
    signIn: mobileSignInFrom(url.searchParams),
    provider: mobileProvider(url.searchParams.get("provider")),
    layoutVariant: await signInLayoutVariant(),
    magicApiKey: process.env.MAGIC_API_KEY || null,
    authApiUrl: resolveAuthApiUrl(process.env.AUTH_API_URL, url.host),
    testAuth: testAuthFor(url.host),
  };
}

export default function AuthMobileRoute() {
  const { signIn, provider, layoutVariant, magicApiKey, authApiUrl, testAuth } = useLoaderData<typeof loader>();
  const [signedIn, setSignedIn] = useState<{
    identity: AuthIdentity;
    how: { type: LoginType; method: ConnectionOption } | null;
  } | null>(null);
  const tracker = useAuthTracker();
  const [framed, setFramed] = useState<boolean | null>(null);

  useEffect(() => {
    try {
      setFramed(window.top !== window.self);
    } catch {
      setFramed(true);
    }
  }, []);

  if (framed === null) return null;
  if (framed) {
    return (
      <p className={styles.notice} role="alert">
        {t("mobile_handoff.framed")}
      </p>
    );
  }
  if (!signIn) {
    return (
      <p className={styles.notice} role="alert">
        {MALFORMED_MOBILE_LINK}
      </p>
    );
  }

  if (signedIn) {
    const { identity, how } = signedIn;
    return (
      <MobileHandoff
        identity={identity}
        signIn={signIn}
        authApiUrl={authApiUrl}
        onStartOver={() => window.location.assign(mobilePath(signIn))}
        onHandedOff={how ? () => tracker.loginSuccess(identity.signer, how.type, how.method) : undefined}
      />
    );
  }

  return (
    <LoginPage
      redirectTo={mobilePath(signIn)}
      layoutVariant={layoutVariant}
      magicApiKey={magicApiKey}
      loginMethod={provider}
      handoff={{ mobile: signIn, sessionMs: MOBILE_IDENTITY_MS, testAuth, onSignedIn: (identity, how) => setSignedIn({ identity, how }) }}
      authApiUrl={authApiUrl}
    />
  );
}
