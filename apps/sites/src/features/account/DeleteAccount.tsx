import { useId, useRef, useState, type ComponentType, type RefObject } from "react";
import { useLocation, useNavigate } from "react-router";

import {
  Alert,
  Button,
  CheckboxLabel,
  GeneralFavorites,
  GeneralGift,
  GeneralMarketplace,
  GeneralWarningError,
  InputWebCreatorTools,
  MenusEditProfile,
  MenusFriends,
  MenusNotifications,
  Modal,
  useChromeAuth,
  type IconProps,
} from "@dcl/one-ui";
import { useMutation } from "@tanstack/react-query";

import { magicApiKey } from "@/data/lib/auth/magic-config";
import { magicClient } from "@/data/lib/auth/magic-session";
import { getIdentity } from "@/data/lib/auth/session";
import { signRequest } from "@/data/lib/auth/signer";
import type { AuthIdentity } from "@/data/lib/auth/types";

import { ACCOUNT_COPY, DELETE_COPY } from "./copy";
import styles from "./DeleteAccount.module.css";
import { useMagicAccount } from "./useMagicAccount";

const copy = ACCOUNT_COPY.magicDeletion;
const COPY = DELETE_COPY;

const LOST: readonly { id: keyof typeof COPY.lost; Icon: ComponentType<IconProps> }[] = [
  { id: "profile", Icon: MenusEditProfile },
  { id: "social", Icon: MenusFriends },
  { id: "marketplace", Icon: GeneralMarketplace },
  { id: "credits", Icon: GeneralGift },
  { id: "favorites", Icon: GeneralFavorites },
  { id: "notifications", Icon: MenusNotifications },
];

class DeletionError extends Error {
  constructor(message: string, readonly support = false) {
    super(message);
  }
}

/** The relay's 403s share a status, so its `code` field tells them apart. */
const FORBIDDEN = new Map<unknown, string>([
  ["origin_not_allowed", copy.originRefused],
  ["token_too_old", copy.forbidden],
  ["token_reused", copy.reused],
  ["wallet_mismatch", copy.walletMismatch],
]);

function deletionError(status: number, code: unknown): DeletionError {
  switch (status) {
    case 401: return new DeletionError(copy.signInAgain);
    case 403: return new DeletionError(FORBIDDEN.get(code) ?? copy.signInAgain);
    case 429: return new DeletionError(copy.rateLimited, true);
    case 502:
    case 504: return new DeletionError(copy.unknown);
    case 503: return new DeletionError(copy.unavailable, true);
    default: return new DeletionError(copy.failed);
  }
}

async function errorCode(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
}

/**
 * `/account/delete`: what deleting the account loses, the key backup it asks for first and, behind
 * that acknowledgement, the confirmation dialog. Only a Magic account (Google, Apple, Discord or X) can be deleted here:
 * the deletion is Magic's, asked for with the session this browser holds.
 */
export function DeleteAccount({ identity }: { identity: AuthIdentity }) {
  const titleId = useId();
  const auth = useChromeAuth();
  const navigate = useNavigate();
  // The settings' own link state: Close still knows where the reader entered them.
  const { state } = useLocation();
  const magic = useMagicAccount(identity.signer);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  // Only for the account the top bar is on: sign-out after the deletion must end this account's session, not another one.
  const own = auth.account.toLowerCase() === identity.signer.toLowerCase();
  const available = magic === true && own && Boolean(auth.onSignOut);

  return (
    <section className={styles.root} aria-labelledby={titleId}>
      <Alert tone="error" role="status" icon={<GeneralWarningError aria-hidden="true" />} title={<span id={titleId}>{COPY.title}</span>}>
        {COPY.irreversible}
      </Alert>

      <div className={styles.card}>
        <h2 className={styles.cardTitle}>{COPY.lostTitle}</h2>
        <ul className={styles.lost}>
          {LOST.map(({ id, Icon }) => (
            <li key={id} className={styles.lostItem}>
              <Icon size={24} aria-hidden="true" />
              <span>
                <strong className={styles.lostName}>{COPY.lost[id].name}:</strong> {COPY.lost[id].detail}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <Alert tone="warning" title={COPY.assetsTitle}>
        {COPY.assets}
        <br />
        <br />
        {COPY.backup}
      </Alert>
      <div className={styles.end}>
        {/* A real link (opens in a new tab, reads as one), routed in place so Close keeps where the reader came from. */}
        <Button
          variant="outline"
          size="md"
          href="/account/security"
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            void navigate("/account/security", { state });
          }}
        >
          {COPY.goToSecurity}
        </Button>
      </div>

      {available ? (
        <>
          <CheckboxLabel label={COPY.acknowledge} checked={acknowledged} onCheckedChange={setAcknowledged} />
          <Button ref={deleteRef} className={styles.delete} size="md" viewport="responsive" disabled={!acknowledged} onClick={() => setConfirming(true)}>
            {COPY.action}
          </Button>
        </>
      ) : magic === undefined ? null : (
        <p className={styles.unavailable}>{COPY.unavailable}</p>
      )}
      {confirming && available && auth.onSignOut ? (
        <ConfirmDeletion address={identity.signer} onSignOut={auth.onSignOut} returnFocusRef={deleteRef} onClose={() => setConfirming(false)} />
      ) : null}
    </section>
  );
}

function ConfirmDeletion({
  address,
  onSignOut,
  returnFocusRef,
  onClose,
}: {
  address: string;
  onSignOut: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const deletion = useMutation({
    mutationFn: async () => {
      const identity = getIdentity();
      if (!identity || identity.signer.toLowerCase() !== address.toLowerCase()) {
        throw new Error(copy.signInAgain);
      }
      const magic = await magicClient(magicApiKey());
      if (!(await magic.user.isLoggedIn())) {
        throw new Error(copy.magicSignIn);
      }
      const didToken = await magic.user.getIdToken({ lifespan: 120 });
      const url = "/auth-api/accounts";
      const { headers } = await signRequest(identity, "DELETE", url, { didToken });
      const response = await fetch(url, { method: "DELETE", headers }).catch(() => {
        throw new DeletionError(copy.unknown);
      });
      if (!response.ok) throw deletionError(response.status, await errorCode(response));
      await response.body?.cancel().catch(() => {});
    },
    onSuccess: () => {
      onClose();
      onSignOut();
    },
  });

  const close = () => {
    deletion.reset();
    onClose();
  };

  return (
    <Modal
      variant="web"
      title={COPY.confirmTitle}
      description={COPY.irreversible}
      returnFocusRef={returnFocusRef}
      onClose={close}
      dismissible={!deletion.isPending}
      actions={
        <>
          <Button variant="outline" size="md" viewport="responsive" disabled={deletion.isPending} onClick={close}>
            {copy.cancel}
          </Button>
          <Button
            size="md"
            viewport="responsive"
            disabled={typed.trim() !== COPY.word}
            loading={deletion.isPending}
            onClick={() => deletion.mutate()}
          >
            {COPY.action}
          </Button>
        </>
      }
    >
      <InputWebCreatorTools
        label={COPY.typeLabel}
        name="confirmation"
        autoComplete="off"
        placeholder={COPY.word}
        value={typed}
        disabled={deletion.isPending}
        onChange={(event) => setTyped(event.currentTarget.value)}
      />
      {deletion.error && (
        <p role="alert">
          {deletion.error.message}
          {deletion.error instanceof DeletionError && deletion.error.support && (
            <>
              {" "}
              <a href={copy.supportHref} target="_blank" rel="noopener noreferrer">
                {copy.support}
              </a>
            </>
          )}
        </p>
      )}
    </Modal>
  );
}
