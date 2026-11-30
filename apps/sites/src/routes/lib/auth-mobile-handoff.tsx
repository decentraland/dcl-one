// from: auth@e081cc6:src/components/Pages/MobileAuthPage/MobileAuthSuccess.tsx (a three-second countdown into the app,
//       "Could not open …" with Try Again), MobileAuthPage.tsx and MobileCallbackPage.tsx (POST /identities with
//       isMobile and the app's authRequestId), src/modules/translations/en.json (mobile_auth)
// decentraland/auth is Apache-2.0.
// The end of the mobile app's sign-in, from /auth/mobile or from /auth/callback after a social provider: the session the
// player signed is posted for the app, then the page opens the app on it.

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

import { postIdentityHandoff } from "@/data/lib/auth/deeplink-identity";
import type { AuthIdentity } from "@/data/lib/auth/types";
import type { MobileSignIn } from "@/features/auth/mobile/mobile-flow";

import { handoffWithDeadline } from "./auth-api-client";
import { getSigninDeeplink, launchDeepLink } from "./auth-deeplink";

/** The app the handoff opens, as upstream names it for the mobile targets. */
export const MOBILE_APP_NAME = "Decentraland Mobile App";
const COUNTDOWN_SECONDS = 3;

type Props = {
  identity: AuthIdentity;
  signIn: MobileSignIn;
  authApiUrl: string;
  /** Back to the start of the mobile sign-in, for the same request. */
  onStartOver: () => void;
  /** Called once, when the session has been posted for the app: the sign-in's success, as upstream counts it. */
  onHandedOff?: () => void;
};

type Step =
  | { kind: "confirm" }
  | { kind: "posting" }
  | { kind: "post_failed"; message: string }
  | { kind: "opening"; identityId: string }
  | { kind: "not_opened"; identityId: string };

const card: CSSProperties = {
  maxWidth: 460,
  // A 16px gutter on a phone, centred on anything wider.
  margin: "10vh max(16px, calc((100% - 460px) / 2)) 0",
  padding: "28px 24px 32px",
  borderRadius: 12,
  background: "#1b1822",
  color: "#fcfcfc",
  fontFamily: "Inter, system-ui, sans-serif",
  textAlign: "center",
};
const subtle: CSSProperties = { color: "#a09ba8", fontSize: 15, lineHeight: 1.5, whiteSpace: "pre-line" };
const button: CSSProperties = {
  display: "block",
  width: "100%",
  padding: "14px 22px",
  borderRadius: 10,
  border: "none",
  background: "var(--brand-cta)",
  color: "#fff",
  fontSize: 16,
  fontWeight: 600,
  cursor: "pointer",
  marginTop: 16,
};

export function MobileHandoff({ identity, signIn, authApiUrl, onStartOver, onHandedOff }: Props) {
  // Nothing is posted before the player confirms: the link that opened the sign-in names the request the session is
  // bound to, so a link from someone else would hand this account to their app.
  const [step, setStep] = useState<Step>({ kind: "confirm" });
  const posting = useRef(false);
  const handedOff = useRef(false);

  const post = useCallback(async () => {
    // Once at a time: each post makes an identity on the server.
    if (posting.current) return;
    posting.current = true;
    setStep({ kind: "posting" });
    try {
      const { identityId } = await handoffWithDeadline((opts) =>
        postIdentityHandoff(identity, authApiUrl, { ...opts, isMobile: true, authRequestId: signIn.authRequestId ?? undefined }),
      );
      setStep({ kind: "opening", identityId });
      if (!handedOff.current) {
        handedOff.current = true;
        onHandedOff?.();
      }
    } catch (err) {
      setStep({ kind: "post_failed", message: err instanceof Error && err.message ? err.message : "Unknown error" });
    } finally {
      posting.current = false;
    }
  }, [identity, authApiUrl, signIn.authRequestId, onHandedOff]);

  const onFailed = useCallback(() => setStep((s) => (s.kind === "opening" ? { kind: "not_opened", identityId: s.identityId } : s)), []);
  const onRetry = useCallback(() => setStep((s) => (s.kind === "not_opened" ? { kind: "opening", identityId: s.identityId } : s)), []);

  if (step.kind === "confirm") {
    return (
      <div style={card}>
        <h2>{`Sign in to the ${MOBILE_APP_NAME}`}</h2>
        <p style={subtle}>You signed in as:</p>
        <p style={{ ...subtle, fontFamily: "monospace", fontSize: 13, wordBreak: "break-all", color: "#fcfcfc" }}>{identity.signer}</p>
        <p style={{ ...subtle, fontSize: 14 }}>
          {`Continue only if you started this sign-in in the ${MOBILE_APP_NAME} on this phone: it signs the app in with this account.`}
        </p>
        <button type="button" style={button} onClick={() => void post()}>
          Continue
        </button>
        <button type="button" style={{ ...button, background: "transparent", color: "#a09ba8" }} onClick={onStartOver}>
          Use another account
        </button>
      </div>
    );
  }

  if (step.kind === "posting") {
    return (
      <div style={card}>
        <h2>Signing you in&#x2026;</h2>
        <p style={subtle}>{`Getting your session ready for the ${MOBILE_APP_NAME}.`}</p>
      </div>
    );
  }

  if (step.kind === "post_failed") {
    return (
      <div style={card}>
        <h2>Couldn&#x2019;t complete the sign-in</h2>
        <p style={subtle}>Something went wrong handing your sign-in to the app.</p>
        <p style={{ ...subtle, color: "#ff5c77" }} role="alert">
          {step.message}
        </p>
        <button type="button" style={button} onClick={() => void post()}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <OpenApp
      deepLinkUrl={getSigninDeeplink(undefined, step.identityId, false, signIn.authRequestId)}
      failed={step.kind === "not_opened"}
      onFailed={onFailed}
      onRetry={onRetry}
      onStartOver={onStartOver}
    />
  );
}

function OpenApp({
  deepLinkUrl,
  failed,
  onFailed,
  onRetry,
  onStartOver,
}: {
  deepLinkUrl: string;
  failed: boolean;
  onFailed: () => void;
  onRetry: () => void;
  onStartOver: () => void;
}) {
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  const launching = useRef(false);
  // The countdown opens the app once; after that only a click does (Return to…, or Try again's new countdown).
  const autoLaunched = useRef(false);

  const launch = useCallback(async () => {
    if (launching.current) return;
    launching.current = true;
    const opened = await launchDeepLink(deepLinkUrl);
    launching.current = false;
    if (!opened) onFailed();
  }, [deepLinkUrl, onFailed]);

  // The tick stays pure; the launch is the effect below, so a doubled updater can't open the app twice.
  useEffect(() => {
    if (failed) return;
    const interval = setInterval(() => setCountdown((n) => (n <= 0 ? 0 : n - 1)), 1000);
    return () => clearInterval(interval);
  }, [failed]);

  useEffect(() => {
    if (failed || countdown !== 0 || autoLaunched.current) return;
    autoLaunched.current = true;
    void launch();
  }, [countdown, failed, launch]);

  if (failed) {
    return (
      <div style={card}>
        <h2>{`Could not open ${MOBILE_APP_NAME}`}</h2>
        <p style={subtle}>{`The application could not be launched. Please make sure ${MOBILE_APP_NAME} is installed and try again.`}</p>
        <button
          type="button"
          style={button}
          onClick={() => {
            autoLaunched.current = false;
            setCountdown(COUNTDOWN_SECONDS);
            onRetry();
          }}
        >
          Try again
        </button>
        <button type="button" style={{ ...button, background: "transparent", color: "#a09ba8" }} onClick={onStartOver}>
          Sign in again
        </button>
      </div>
    );
  }

  return (
    <div style={card}>
      <h2>Sign In Successful</h2>
      <p style={subtle}>
        {countdown > 0
          ? `You will be redirected to\n${MOBILE_APP_NAME} in ${countdown}...`
          : `Redirecting to ${MOBILE_APP_NAME}...`}
      </p>
      <button type="button" style={button} onClick={() => void launch()}>
        {`Return to ${MOBILE_APP_NAME}`}
      </button>
    </div>
  );
}
