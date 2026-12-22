import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Alert, Button, CheckboxLabel, InputWebCreatorTools, SegmentedSwitchText, dclLogoUrl } from "@dcl/one-ui";
import { subscribeSiteNewsletter } from "@web-core/newsletter";
import { completeReferralSignup } from "@/data/lib/catalyst/social/referrals";
import { getIdentity } from "@/data/lib/auth/session";
import { isIdentityExpired } from "@/data/lib/auth/expiry";
import type { AuthIdentity } from "@/data/lib/auth/types";
import {
  currentAppearance, hasName, profileName, readProfile, saveInitialProfile, starterAvatars,
} from "@/data/lib/catalyst/initial-profile";
import type { Starter } from "@/data/lib/catalyst/initial-profile";
import { loginPath } from "../login/redirect";
import styles from "./QuickSetup.module.css";

type Setup = {
  identity: AuthIdentity;
  previous: Awaited<ReturnType<typeof readProfile>>;
  choices: Starter[];
  selected: Starter;
};

function pick(items: Starter[]) {
  return items[Math.floor(Math.random() * items.length)];
}

export default function QuickSetup({ target }: { target: string }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [subscribe, setSubscribe] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [newsletterFailed, setNewsletterFailed] = useState(false);
  const saving = useRef(false);
  const owner = useRef("");
  const selection = useRef("");

  // A timed-out write may already have landed. Keep the submitted opt-in
  // until a read confirms the profile, and consume it only once.
  const pendingEmail = useRef<string | null>(null);
  const finish = useCallback(async (identity: AuthIdentity, signal?: AbortSignal) => {
    await completeReferralSignup(identity, signal);
    if (signal?.aborted) return;
    const address = pendingEmail.current;
    pendingEmail.current = null;
    if (address) {
      try {
        await subscribeSiteNewsletter(address);
      } catch {
        setNewsletterFailed(true);
        return;
      }
    }
    window.location.replace(target);
  }, [target]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const identity = getIdentity();
    if (!identity || isIdentityExpired(identity)) {
      window.location.replace(loginPath(window.location.pathname + window.location.search));
      return;
    }
    if (owner.current !== identity.signer) {
      owner.current = identity.signer;
      selection.current = "";
      pendingEmail.current = null;
      setName("");
      setAccepted(false);
      setSubscribe(false);
      setEmail("");
    }
    setError("");
    setSetup(null);
    void (async () => {
      const previous = await readProfile(identity.signer, signal);
      if (signal.aborted) return;
      if (hasName(previous)) {
        await finish(identity, signal);
        return;
      }
      const existing = currentAppearance(previous);
      const choices = existing ? [existing] : await starterAvatars(signal);
      const selected = choices.find(choice => choice.image === selection.current) ?? pick(choices);
      if (!signal.aborted) setSetup({ identity, previous, choices, selected });
    })().catch(() => {
      if (!signal.aborted) setError("We couldn't load your profile. Please try again.");
    });
    return () => controller.abort();
  }, [retry, finish]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setup || saving.current || !accepted || !profileName.test(name)) return;
    pendingEmail.current = subscribe ? email.trim() : null;
    selection.current = setup.selected.image;
    saving.current = true;
    setBusy(true);
    try {
      await saveInitialProfile(setup.identity, setup.previous, setup.selected, name);
    } catch {
      setError("We couldn't confirm your profile. Check again before continuing.");
      setSetup(null);
      saving.current = false;
      setBusy(false);
      return;
    }
    await finish(setup.identity);
  }

  const valid = profileName.test(name);
  const bodies = [
    { value: "BaseFemale", label: "Feminine" },
    { value: "BaseMale", label: "Masculine" },
  ] as const;
  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <img src={dclLogoUrl} width="48" height="48" alt="Decentraland" />
        {newsletterFailed ? (
          <>
            <h1>Profile created</h1>
            <Alert tone="warning">We couldn't subscribe you to the newsletter. You can sign up later.</Alert>
            <Button onClick={() => window.location.replace(target)}>Continue</Button>
          </>
        ) : error ? (
          <>
            <Alert tone="error">{error}</Alert>
            <Button onClick={() => setRetry(n => n + 1)}>Check again</Button>
            <Button variant="text" href={target}>Continue without editing your profile</Button>
          </>
        ) : !setup ? <p role="status">Checking your profile…</p> : (
          <form onSubmit={submit}>
            <h1>Create your profile</h1>
            <p>You can change your look anytime.</p>
            <fieldset disabled={busy}>
              <div className={styles.preview}>
                <img src={setup.selected.image} alt="Your avatar" />
                {setup.choices.length > 1 && (
                  <div className={styles.options}>
                    {bodies.every(body => setup.choices.some(item => item.body === body.value)) && (
                      <SegmentedSwitchText aria-label="Body type" size="md" className={styles.bodies}
                        options={bodies} value={setup.selected.body} disabled={busy}
                        onChange={body => setSetup({ ...setup, selected: pick(setup.choices.filter(item => item.body === body)) })} />
                    )}
                    <Button type="button" variant="secondary" onClick={() => {
                      const others = setup.choices.filter(item => item.body === setup.selected.body && item !== setup.selected);
                      if (others.length) setSetup({ ...setup, selected: pick(others) });
                    }}>Shuffle</Button>
                  </div>
                )}
              </div>
              <InputWebCreatorTools label="Display name" value={name} maxLength={15} required
                description="Use 1–15 letters or numbers, without spaces."
                error={name && !valid ? "Only letters A–Z and numbers are allowed." : undefined}
                onChange={event => setName(event.target.value)} />
              <CheckboxLabel checked={accepted} onCheckedChange={setAccepted}
                label={<span>I agree to the <a href="/terms" target="_blank" rel="noreferrer">Terms of Use</a> and <a href="/privacy" target="_blank" rel="noreferrer">Privacy Policy</a>.</span>} />
              <CheckboxLabel checked={subscribe} onCheckedChange={setSubscribe} label="Send me the Decentraland newsletter." />
              {subscribe && <InputWebCreatorTools type="email" label="Email address" required
                value={email} onChange={event => setEmail(event.target.value)} />}
              <Button type="submit" loading={busy} disabled={!valid || !accepted || busy}>Create profile</Button>
            </fieldset>
          </form>
        )}
      </section>
    </main>
  );
}
