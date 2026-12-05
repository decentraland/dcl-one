// from: auth@e081cc6:src/components/Pages/QuickSetupPage/QuickSetupPage.tsx. decentraland/auth is Apache-2.0.
// The profile setup for an account without a named profile: it registers the invite's referral when it opens, deploys
// the chosen default look under the chosen name, then marks the referral signed up.

import { QuickSetup, type QuickSetupBodyType, useMediaQuery } from "@dcl/one-ui";
import { subscribeSiteNewsletter } from "@web-core/newsletter";
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { isIdentityExpired } from "@/data/lib/auth/expiry";
import { getIdentity } from "@/data/lib/auth/session";
import type { AuthIdentity } from "@/data/lib/auth/types";
import {
  DeployAnswerLostError,
  deployProfileFromDefault,
  MAX_NAME_LENGTH,
  NAME_RE,
  ProfileExistsError,
  randomDefaultProfile,
} from "@/data/lib/catalyst/profile-deploy";
import { profileState } from "@/data/lib/catalyst/social/profile";
import { markReferralSignedUp, registerReferral } from "@/data/lib/catalyst/social/referrals";
import { loginPath, safeRedirectTarget } from "@/features/auth/login/redirect";
import { rememberedEmail } from "@/features/auth/login/remember";
import { useAuthTracker } from "@/features/auth/telemetry";

const WearablePreview = lazy(() => import("@/features/wearable-preview/WearablePreview"));

/** The width at which the setup shows the chosen look; below it the preview is not loaded at all. */
const WIDE = "(min-width: 768px)";

const NEWSLETTER_DEADLINE_MS = 10_000;

/** A typed newsletter email must look like one before the form submits, as upstream's validating field requires. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The preview is decoration: a failed chunk leaves the form without it rather than replacing the page. */
class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** The session, unless it is gone or expired. */
function liveIdentity(): AuthIdentity | null {
  const identity = getIdentity();
  return identity && !isIdentityExpired(identity) ? identity : null;
}

export type QuickSetupPageProps = {
  /** Where the account goes once set up, as the sign-in passed it on. */
  redirectTo: string | null;
  /** The invite's referrer, already checked to be a wallet address. */
  referrer: string | null;
  /** The Decentraland peer of this node's network, or null when the network is not known. */
  daoPeer: string | null;
};

type Phase = { kind: "checking" } | { kind: "form"; identity: AuthIdentity } | { kind: "ready" };

export function QuickSetupPage({ redirectTo, referrer, daoPeer }: QuickSetupPageProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [inheritedEmail, setInheritedEmail] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [subscribe, setSubscribe] = useState(false);
  const [agree, setAgree] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [bodyType, setBodyType] = useState<QuickSetupBodyType>("A");
  const [profile, setProfile] = useState(() => randomDefaultProfile("A"));
  const registered = useRef(false);
  const formTracked = useRef(false);
  // Whether an earlier submit on this page sent its deployment and lost the answer, so it may have landed.
  const answerLost = useRef(false);
  const tracker = useAuthTracker();
  const wide = useMediaQuery(WIDE);

  const target = useCallback(() => safeRedirectTarget(redirectTo, new URL(window.location.href)), [redirectTo]);
  // Leaving replaces the setup in the history, so Back does not open it again.
  const goOn = useCallback(() => window.location.replace(target()), [target]);
  // The sign-in comes back to this page, whose URL carries the target and the referrer.
  const signIn = useCallback(
    () => window.location.replace(loginPath(window.location.pathname + window.location.search)),
    [],
  );

  // No session signs in first. An account whose profile is already named, or whose profile can't be read, goes on,
  // so a default never replaces a profile it has. Otherwise the invite is registered, once, before the form shows.
  useEffect(() => {
    const identity = liveIdentity();
    if (!identity) {
      signIn();
      return;
    }
    setInheritedEmail(rememberedEmail());
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const state = await profileState(identity.signer, { signal, daoPeer });
      if (signal.aborted) return;
      if (state !== "incomplete") {
        goOn();
        return;
      }
      // reached once the profile is found incomplete, before the referral goes out, as upstream sends it
      if (!formTracked.current) {
        formTracked.current = true;
        tracker.setupCheckpoint("reached");
      }
      if (referrer && !registered.current) {
        await registerReferral(identity, referrer, signal);
        // only once it went out: an aborted run leaves it to the next one
        if (!signal.aborted) registered.current = true;
      }
      if (signal.aborted) return;
      setPhase({ kind: "form", identity });
    })();
    return () => controller.abort();
  }, [goOn, signIn, referrer, daoPeer, tracker]);

  const nameInvalid = name.length > MAX_NAME_LENGTH || (name.length > 0 && !NAME_RE.test(name));
  const emailInvalid = !inheritedEmail && email.trim().length > 0 && !EMAIL_RE.test(email.trim());
  const canSubmit = name.trim().length > 0 && agree && !nameInvalid && !emailInvalid && !deploying;

  const submit = useCallback(async () => {
    if (!canSubmit || phase.kind !== "form") return;
    const identity = liveIdentity();
    if (!identity || identity.signer.toLowerCase() !== phase.identity.signer.toLowerCase()) {
      signIn();
      return;
    }
    setDeploying(true);
    setDeployError(null);
    try {
      await deployProfileFromDefault({ identity, defaultProfile: profile, name: name.trim(), daoPeer });
    } catch (err) {
      if (err instanceof DeployAnswerLostError) answerLost.current = true;
      if (err instanceof ProfileExistsError && !answerLost.current) {
        // the account already had a named profile: nothing to set up
        goOn();
        return;
      }
      // after an earlier deployment whose answer was lost, a named profile there is that one: it counts as saved
      if (!(err instanceof ProfileExistsError)) {
        setDeployError(err instanceof Error ? err.message : "The profile could not be saved. Please try again.");
        setDeploying(false);
        return;
      }
    }
    if (referrer) await markReferralSignedUp(identity);
    const newsletter = inheritedEmail ? (subscribe ? inheritedEmail : "") : email.trim();
    if (newsletter) {
      // Best effort, and never holds the ready screen past its deadline.
      await subscribeSiteNewsletter(newsletter, "auth", AbortSignal.timeout(NEWSLETTER_DEADLINE_MS)).catch(
        (err: unknown) => {
          console.warn(`[setup] newsletter: ${err instanceof Error ? err.message : String(err)}`);
        },
      );
    }
    tracker.setupCheckpoint("completed");
    setPhase({ kind: "ready" });
  }, [canSubmit, phase, signIn, goOn, profile, name, daoPeer, referrer, inheritedEmail, subscribe, email, tracker]);

  return (
    <QuickSetup
      phase={phase.kind}
      name={name}
      onNameChange={setName}
      maxNameLength={MAX_NAME_LENGTH}
      nameInvalid={nameInvalid}
      inheritedEmail={inheritedEmail}
      email={email}
      emailInvalid={emailInvalid}
      onEmailChange={setEmail}
      subscribe={subscribe}
      onSubscribeChange={setSubscribe}
      agree={agree}
      onAgreeChange={setAgree}
      bodyType={bodyType}
      onBodyTypeChange={(next) => {
        setBodyType(next);
        setProfile(randomDefaultProfile(next));
      }}
      onRandomize={() => setProfile(randomDefaultProfile(bodyType))}
      canSubmit={canSubmit}
      deploying={deploying}
      deployError={deployError}
      onSubmit={() => void submit()}
      onStartExploring={goOn}
      avatar={
        wide ? (
          <PreviewBoundary>
            <Suspense fallback={null}>
              <WearablePreview profile={profile} controls={false} />
            </Suspense>
          </PreviewBoundary>
        ) : null
      }
    />
  );
}
