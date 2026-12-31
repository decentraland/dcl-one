import type { CSSProperties } from "react";
import { useLoaderData, useSearchParams } from "react-router";

import {
  clearVerifiedWalletCookie,
  serializeVerifiedWalletCookie,
} from "@/core/lib/telemetry/session";
import { thirdwebSecretKey } from "@/data/lib/auth/thirdweb/config";
import { getWalletForToken } from "@/data/lib/auth/thirdweb/index";
import MagicCallback from "@/features/auth/login/MagicCallback";
import { mobilePath } from "@/features/auth/mobile/mobile-flow";

import { resolveAuthApiUrl } from "../lib/auth-deeplink";
import { MobileHandoff } from "../lib/auth-mobile-handoff";

import type { Route } from "./+types/auth.callback";

export function meta(_args: Route.MetaArgs) {
  return [{ title: "Signing you in \u{2014} Decentraland" }];
}

/**
 * Never cached, and never inside another page: a mobile app's social sign-in ends here with the confirmation that
 * releases its session, which another site must not be able to lay its own buttons over.
 */
export function headers(): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
  };
}

export function loader({ request }: Route.LoaderArgs) {
  // Magic's publishable key: public by design, but deployment configuration, so it comes from the environment.
  return {
    magicApiKey: process.env.MAGIC_API_KEY || null,
    // where a mobile app's social sign-in posts its session for the app
    authApiUrl: resolveAuthApiUrl(process.env.AUTH_API_URL, new URL(request.url).host),
  };
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ ok: false }, { status: 405 });
  }

  let token = "";
  let signout = false;
  try {
    const body = (await request.json()) as { token?: unknown; signout?: unknown };
    if (typeof body?.token === "string") token = body.token;
    if (body?.signout === true) signout = true;
  } catch {
  }

  if (signout) {
    return Response.json(
      { ok: true },
      { headers: { "Set-Cookie": clearVerifiedWalletCookie() } },
    );
  }

  const address = token ? await getWalletForToken(token, request.signal, thirdwebSecretKey()) : null;
  if (!address) {
    return Response.json(
      { ok: false },
      { status: 401, headers: { "Set-Cookie": clearVerifiedWalletCookie() } },
    );
  }

  return Response.json(
    { ok: true, address },
    {
      status: 200,
      headers: { "Set-Cookie": serializeVerifiedWalletCookie(address) },
    },
  );
}

/**
 * Magic's sign-ins (Google, Apple, Discord, X) return here, carrying their target in `state`. A link with `next` or
 * `authResult` is the in-app wallet's return instead: no sign-in on this site starts one, so none finishes here, and
 * the link keeps its own message and page, whether it was cancelled or carries a result.
 */
export default function AuthCallbackRoute() {
  const { magicApiKey, authApiUrl } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const inApp = params.has("authResult") || params.has("next");
  return inApp ? (
    <InAppReturn carriesResult={params.has("authResult")} />
  ) : (
    <MagicCallback
      magicApiKey={magicApiKey}
      mobileHandoff={(identity, signIn, onHandedOff) => (
        <MobileHandoff
          identity={identity}
          signIn={signIn}
          authApiUrl={authApiUrl}
          onStartOver={() => window.location.assign(mobilePath(signIn))}
          onHandedOff={onHandedOff}
        />
      )}
    />
  );
}

/** A result is never read: a link from anywhere (a bookmark, the history, another site) signs nobody in. */
function InAppReturn({ carriesResult }: { carriesResult: boolean }) {
  return (
    <main style={wrap}>
      <h1 style={{ fontSize: 22, margin: 0 }}>Sign-in failed</h1>
      <p style={{ color: "rgba(232,232,240,0.7)" }}>
        {carriesResult
          ? "This sign-in wasn't started in this tab. Please sign in again."
          : "Sign-in didn't return a result. Please try again."}
      </p>
      <a href="/" style={link}>
        &#x2190; Back to Decentraland
      </a>
    </main>
  );
}

const wrap: CSSProperties = {
  maxWidth: 520,
  margin: "0 auto",
  padding: "80px 24px",
  color: "#e8e8f0",
  font: "15px/1.6 system-ui, sans-serif",
  textAlign: "center",
};

const link: CSSProperties = {
  color: "#ff2d55",
  textDecoration: "none",
  font: "600 14px/1 system-ui, sans-serif",
};
