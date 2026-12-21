import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { dclLogoUrl } from "@dcl/one-ui";
import { subscribeSiteNewsletter } from "@web-core/newsletter";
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

  useEffect(() => {
    let cancelled = false;
    const identity = getIdentity();
    if (!identity || isIdentityExpired(identity)) {
      window.location.replace(loginPath(window.location.pathname + window.location.search));
      return;
    }
    if (owner.current !== identity.signer) {
      owner.current = identity.signer;
      selection.current = "";
      setName("");
      setAccepted(false);
      setSubscribe(false);
      setEmail("");
    }
    setError("");
    setSetup(null);
    void (async () => {
      const previous = await readProfile(identity.signer);
      if (cancelled) return;
      if (hasName(previous)) {
        window.location.replace(target);
        return;
      }
      const existing = currentAppearance(previous);
      const choices = existing ? [existing] : await starterAvatars();
      const selected = choices.find(choice => choice.image === selection.current) ?? pick(choices);
      if (!cancelled) setSetup({ identity, previous, choices, selected });
    })().catch(() => {
      if (!cancelled) setError("We couldn't load your profile. Please try again.");
    });
    return () => { cancelled = true; };
  }, [retry, target]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setup || saving.current || !accepted || !profileName.test(name.trim())) return;
    selection.current = setup.selected.image;
    saving.current = true;
    setBusy(true);
    try {
      await saveInitialProfile(setup.identity, setup.previous, setup.selected, name.trim());
    } catch {
      setError("We couldn't confirm your profile. Check again before continuing.");
      setSetup(null);
      saving.current = false;
      setBusy(false);
      return;
    }
    if (subscribe) {
      try {
        await subscribeSiteNewsletter(email.trim());
      } catch {
        setNewsletterFailed(true);
        return;
      }
    }
    window.location.replace(target);
  }

  const valid = profileName.test(name.trim());
  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <img src={dclLogoUrl} width="48" height="48" alt="Decentraland" />
        {newsletterFailed ? (
          <>
            <h1>Profile created</h1>
            <p>We couldn't subscribe you to the newsletter. You can sign up later.</p>
            <button onClick={() => window.location.replace(target)}>Continue</button>
          </>
        ) : error ? (
          <>
            <p role="alert">{error}</p>
            <button onClick={() => setRetry(n => n + 1)}>Check again</button>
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
                    {["BaseFemale", "BaseMale"].map((body, i) => {
                      const group = setup.choices.filter(item => item.body === body);
                      return group.length > 0 && (
                        <button key={body} type="button" aria-pressed={body === setup.selected.body}
                          onClick={() => setSetup({ ...setup, selected: pick(group) })}>Body {i + 1}</button>
                      );
                    })}
                    <button type="button" onClick={() => {
                      const others = setup.choices.filter(item => item.body === setup.selected.body && item !== setup.selected);
                      if (others.length) setSetup({ ...setup, selected: pick(others) });
                    }}>Shuffle</button>
                  </div>
                )}
              </div>
              <label htmlFor="profile-name">Display name</label>
              <input id="profile-name" value={name} maxLength={15} required aria-describedby="name-hint"
                aria-invalid={!!name && !valid} onChange={event => setName(event.target.value)} />
              <small id="name-hint">Use 1–15 letters or numbers, without spaces.</small>
              <label><input type="checkbox" required checked={accepted} onChange={event => setAccepted(event.target.checked)} />
                <span>I agree to the <a href="/terms" target="_blank" rel="noreferrer">Terms of Use</a> and <a href="/privacy" target="_blank" rel="noreferrer">Privacy Policy</a>.</span>
              </label>
              <label><input type="checkbox" checked={subscribe} onChange={event => setSubscribe(event.target.checked)} />
                Send me the Decentraland newsletter.
              </label>
              {subscribe && <input type="email" aria-label="Email address" placeholder="Email address" required
                value={email} onChange={event => setEmail(event.target.value)} />}
              <button type="submit" disabled={!valid || !accepted}>{busy ? "Saving…" : "Create profile"}</button>
            </fieldset>
          </form>
        )}
      </section>
    </main>
  );
}
