// "Assign to avatar", after a NAME is bought: the account's avatar takes the NAME, in place of the purchase's last screen.
// Its session publishes the profile (data/lib/catalyst/assign-name.ts): nothing is asked of a wallet and nothing is paid.
import { useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import styles from "@dcl/one-ui/apps/shop/ShopNameBuyModal.module.css";
import { Alert, ShopNameCardArt } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { nameLabel } from "./offer";
import { getIdentity } from "@/data/lib/auth/session";
import { renameProfileIdentity } from "@/data/lib/auth/use-profile-name";
import { assignName, claimedName, type AssignNameResult } from "@/data/lib/catalyst/assign-name";
import { activeProfileQuery } from "@/data/lib/profile/active-profile";
import { profileKeys } from "@/data/lib/profile/queries";
import { DialogBody, DialogButton, DialogCtas, DialogShell, LoadingBody, PendingBody, ProcessingBody } from "../checkout/components/CheckoutDialog";
import { reportAvatarNameSet } from "../market/lib/funnelEvents";

const TITLE = "Assign to avatar";

/** What each end that isn't the NAME assigned says: the first sentence, and what to do next. */
const PROBLEM: Record<Exclude<AssignNameResult, "assigned" | "unconfirmed"> | "unread", [string, string]> = {
  unread: ["We couldn't load your avatar.", ""],
  session: ["Sign in again with the account that bought this NAME.", ""],
  changed: ["Your avatar changed while you were here.", "Check the name and try again."],
  "not-ready": ["Your NAME isn't ready to use yet.", "Try again in a few minutes."],
  worn: ["Your avatar is wearing an item you no longer own.", "Change it in your backpack, then try again."],
  failed: ["We couldn't change your avatar's name.", ""],
};

type Phase = { kind: "confirm" } | { kind: "saving" } | { kind: "ended"; result: AssignNameResult };

/** `account` bought `name`. `onBack` returns to the purchase's screen; `onClose` leaves it too. */
function AssignNameDialog({ name, account, onBack, onClose }: { name: string; account: string; onBack(): void; onClose(): void }) {
  const wallet = useShopWallet();
  const queries = useQueryClient();
  const profile = useQuery(activeProfileQuery(account));
  const [phase, setPhase] = useState<Phase>({ kind: "confirm" });
  // One send per press, whatever is drawn between two of them.
  const sending = useRef(false);
  const row = profile.data;
  const current = row?.metadata.avatars[0].name?.trim();

  const assign = async () => {
    if (!row || sending.current) return;
    sending.current = true;
    setPhase({ kind: "saving" });
    const identity = getIdentity();
    const result = identity ? await assignName(identity, account, name, row.id).catch(() => "failed" as const) : "session";
    if (result === "assigned") {
      void reportAvatarNameSet(name);
      void renameProfileIdentity(queries, account, name);
      void queries.invalidateQueries({ queryKey: profileKeys.profile(account) });
    }
    sending.current = false;
    setPhase({ kind: "ended", result });
  };
  // Back to the question, over the profile as it is now.
  const again = () => {
    void queries.resetQueries({ queryKey: activeProfileQuery(account).queryKey });
    setPhase({ kind: "confirm" });
  };

  const done = phase.kind === "ended" && phase.result === "assigned";
  const art = (
    <div className={styles.doneArt}>
      <ShopNameCardArt name={name} size="regular" />
    </div>
  );
  const saving = "Changing your avatar's name…";
  const assigned = `Your avatar's name is now ${name}.`;
  const body = (): ReactNode => {
    if (phase.kind === "saving") return <ProcessingBody text={saving} />;
    if (done)
      return (
        <PendingBody testId="assign-name-done" art={art} text={assigned}>
          <DialogCtas>
            <DialogButton variant="primary" onClick={onClose}>
              Done
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      );
    if (phase.kind === "ended" && phase.result === "unconfirmed")
      return (
        <DialogBody testId="assign-name-unconfirmed">
          <Alert tone="warning" title="We couldn't confirm the change.">
            It may already be done: check your avatar&apos;s name in a few minutes. {name} is yours either way.
          </Alert>
          <DialogCtas>
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      );
    if (phase.kind === "confirm" && profile.isFetching) return <LoadingBody />;
    const problem = phase.kind === "ended" ? (phase.result as keyof typeof PROBLEM) : !row ? "unread" : null;
    if (problem) {
      const [headline, message] = PROBLEM[problem];
      const signIn = problem === "session" ? wallet.host?.onSignIn : undefined;
      return (
        <DialogBody testId="assign-name-failed">
          {problem === "session" ? (
            // Read by whoever is signed in, who may not be the buyer.
            <Alert tone="error">{headline}</Alert>
          ) : (
            <Alert tone="error" title={headline}>
              {message} {name} is already yours.
            </Alert>
          )}
          <DialogCtas>
            <DialogButton variant="secondary" onClick={onBack}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" onClick={signIn ? () => signIn() : again}>
              {signIn ? "Sign in" : "Try again"}
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      );
    }
    return (
      <PendingBody
        testId="assign-name-confirm"
        art={art}
        text={
          <>
            Your avatar&apos;s name will change {current ? <>from <b>{current}</b> </> : null}to <b>{name}</b>. Everyone in Decentraland will see it.
          </>
        }
      >
        <DialogCtas>
          <DialogButton variant="secondary" onClick={onBack}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" onClick={() => void assign()}>
            Assign
          </DialogButton>
        </DialogCtas>
      </PendingBody>
    );
  };
  const busy = phase.kind === "saving";
  return (
    <DialogShell title={TITLE} testId="assign-name" busy={busy} tall={busy} onClose={onClose} phase={phase.kind} status={busy ? saving : done ? assigned : ""}>
      {body()}
    </DialogShell>
  );
}

/**
 * What a bought NAME's last screen offers: the button, and the dialog to draw in that screen's place while it is open.
 * No button without a profile to put the NAME on, nor once the avatar has it. `bought` is null until the NAME is `account`'s.
 */
export function useAssignName(bought: { name: string; account: string | null } | null, onClose: () => void) {
  // What it was opened for: it goes on with that until it is left, whatever is read again under it.
  const [open, setOpen] = useState<{ name: string; account: string } | null>(null);
  const label = bought ? nameLabel(bought.name.replace(/\.dcl\.eth$/i, "")) : null;
  const account = label ? (bought?.account ?? null) : null;
  const profile = useQuery({ ...activeProfileQuery(account ?? ""), enabled: !!account });
  // One that can't be read is still offered: the dialog says so and reads it again.
  const offered = !!label && !!account && (profile.isPending || profile.isError || (!!profile.data && claimedName(profile.data) !== label));
  return {
    action: offered ? { label: TITLE, loading: profile.isPending, onClick: () => setOpen({ name: label, account }) } : null,
    dialog: open ? <AssignNameDialog name={open.name} account={open.account} onBack={() => setOpen(null)} onClose={onClose} /> : null,
  };
}

/**
 * The two buttons of a used NAME's last screen, bought with a wallet. "My items" is there from the start and stays in its
 * place. The other one waits for the profile and, when there is none, is the same button with something else to do, so the
 * focus stays on it.
 */
export function BoughtNameCtas({ assign, onMyItems, onClose }: { assign: ReturnType<typeof useAssignName>["action"]; onMyItems(): void; onClose(): void }) {
  return (
    <DialogCtas stack>
      <DialogButton variant="secondary" onClick={onMyItems}>
        My items
      </DialogButton>
      <DialogButton variant="primary" loading={assign?.loading} onClick={assign ? assign.onClick : onClose}>
        {assign ? assign.label : "Continue shopping"}
      </DialogButton>
    </DialogCtas>
  );
}
