import { useId } from "react";

import { Alert, Button } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";

import { SECURITY_COPY } from "./copy";
import styles from "./SecuritySettings.module.css";
import { useMagicAccount } from "./useMagicAccount";

const COPY = SECURITY_COPY;

/**
 * `/account/security`: what a Magic account's private key is (one signed in with Google, Apple, Discord or X), and the way to Magic's own page
 * that reveals it. The key never passes through this site, and a wallet the member connected holds its
 * own key, so only a Magic account is offered the reveal.
 */
export function SecuritySettings({ identity }: { identity: AuthIdentity }) {
  const titleId = useId();
  const magic = useMagicAccount(identity.signer);
  return (
    <section className={styles.root} aria-labelledby={titleId}>
      <div className={styles.block}>
        <h2 id={titleId} className={styles.title}>
          {COPY.title}
        </h2>
        <p className={styles.text}>{COPY.intro}</p>
      </div>
      <div className={styles.block}>
        <h3 className={styles.title}>{COPY.controlTitle}</h3>
        <p className={styles.text}>{COPY.control}</p>
      </div>
      <Alert tone="warning" title={COPY.warningTitle}>
        {COPY.warning}
      </Alert>
      {magic ? (
        <div className={styles.block}>
          <p className={styles.text}>{COPY.reveal}</p>
          <Button className={styles.reveal} size="md" viewport="responsive" href={COPY.revealHref} target="_blank" rel="noopener noreferrer">
            {COPY.revealAction}
          </Button>
        </div>
      ) : magic === undefined ? null : (
        <p className={styles.unavailable}>{COPY.unavailable}</p>
      )}
    </section>
  );
}
