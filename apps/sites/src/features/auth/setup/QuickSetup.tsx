import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { 
  Alert, BackpackBodyFemale, BackpackBodyMale, Button, CheckboxLabel, GeneralDice, GeneralDownArrow,
  InputWebCreatorTools, KebabMenu, Skeleton, dclLogoUrl,
} from "@dcl/one-ui";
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
import { useAuthTracker } from "../telemetry";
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
  const tracker = useAuthTracker();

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
    tracker.termsAccepted();
    tracker.avatarSaved(setup.selected.avatar);
    await finish(setup.identity);
  }

  const valid = profileName.test(name);
  const bodies = [
    { value: "BaseMale", label: "Body type A", Icon: BackpackBodyMale },
    { value: "BaseFemale", label: "Body type B", Icon: BackpackBodyFemale },
  ] as const;
  const logo = <img className={styles.logo} src={dclLogoUrl} width="48" height="48" alt="Decentraland" />;
  if (newsletterFailed || error) {
    return (
      <main className={styles.page} data-centred>
        <section className={styles.message}>
          {logo}
          {newsletterFailed ? (
            <>
              <h1 className={styles.title}>Profile created</h1>
              <Alert tone="warning">We couldn't subscribe you to the newsletter. You can sign up later.</Alert>
              <Button className={styles.submit} onClick={() => window.location.replace(target)}>Continue</Button>
            </>
          ) : (
            <>
              <Alert tone="error">{error}</Alert>
              <div className={styles.actions}>
                <Button className={styles.submit} onClick={() => setRetry(n => n + 1)}>Check again</Button>
                <Button variant="text" size="md" viewport="responsive" href={target}>Continue without editing your profile</Button>
              </div>
            </>
          )}
        </section>
      </main>
    );
  }
  if (!setup) {
    return (
      <main className={styles.page}>
        <section className={styles.setup} aria-busy="true">
          <div className={styles.columns}>
            <div className={styles.head}>
              {logo}
              <div className={styles.titles}>
                <Skeleton className={styles.titleBlock} />
                <p className={styles.lead} role="status">Checking your profile…</p>
              </div>
            </div>
            <div className={styles.look}>
              <div className={styles.stage} />
              <Skeleton className={styles.optionsBlock} />
            </div>
            <div className={styles.fields}>
              <Skeleton className={styles.fieldBlock} />
              <Skeleton className={styles.consentsBlock} />
              <Skeleton className={styles.submitBlock} />
            </div>
          </div>
        </section>
      </main>
    );
  }
  const current = bodies.find(body => body.value === setup.selected.body) ?? bodies[0];
  return (
    <main className={styles.page}>
      <form className={styles.setup} onSubmit={submit}>
        <fieldset className={styles.columns} disabled={busy}>
          <div className={styles.head}>
            {logo}
            <div className={styles.titles}>
              <h1 className={styles.title}>Create your profile</h1>
              <p className={styles.lead}>You can change your look anytime.</p>
            </div>
          </div>
          <div className={styles.look}>
            <div className={styles.stage}>
              <img src={setup.selected.image} alt="Your avatar" />
            </div>
            {setup.choices.length > 1 && (
              <div className={styles.options}>
                {bodies.every(body => setup.choices.some(item => item.body === body.value)) && (
                  <KebabMenu label={current.label} side="top" disabled={busy} className={styles.body}
                    items={close => bodies.map(({ value, label, Icon }) => ({
                      kind: "option", label, icon: <Icon size={20} />, checked: value === current.value,
                      onClick: () => {
                        close();
                        if (value !== current.value) setSetup({ ...setup, selected: pick(setup.choices.filter(item => item.body === value)) });
                      },
                    }))}
                    trigger={(props, open) => (
                      <Button {...props} type="button" variant="secondary" size="md" viewport="responsive"
                        leadingIcon={<current.Icon />} trailingIcon={<GeneralDownArrow className={open ? styles.up : undefined} />}>{current.label}</Button>
                    )} />
                )}
                <Button type="button" variant="secondary" size="md" viewport="responsive" leadingIcon={<GeneralDice />} onClick={() => {
                  const others = setup.choices.filter(item => item.body === setup.selected.body && item !== setup.selected);
                  if (others.length) setSetup({ ...setup, selected: pick(others) });
                }}>Randomize</Button>
              </div>
            )}
          </div>
          <div className={styles.fields}>
            <InputWebCreatorTools label="Display name" value={name} maxLength={15} required
              description="Use 1–15 letters or numbers, without spaces."
              error={name && !valid ? "Only letters A–Z and numbers are allowed." : undefined}
              onChange={event => setName(event.target.value)} />
            <div className={styles.consents}>
              <CheckboxLabel checked={accepted} onCheckedChange={setAccepted}
                label={<span>I agree to the <a href="/terms" target="_blank" rel="noreferrer">Terms of Use</a> and <a href="/privacy" target="_blank" rel="noreferrer">Privacy Policy</a>.</span>} />
              <CheckboxLabel checked={subscribe} onCheckedChange={setSubscribe} label="Send me the Decentraland newsletter." />
            </div>
            {subscribe && <InputWebCreatorTools type="email" label="Email address" required
              value={email} onChange={event => setEmail(event.target.value)} />}
            <Button className={styles.submit} type="submit" loading={busy} disabled={!valid || !accepted || busy}>Create profile</Button>
          </div>
        </fieldset>
      </form>
    </main>
  );
}
