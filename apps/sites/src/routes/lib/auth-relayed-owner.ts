// The owner of a relayed request this document claimed (auth-relayed-submissions.ts): one per request id, for the life
// of the document, not of the page that claimed it. A route the reader navigates away from, inside the app, while its
// call is with the relayer would otherwise take the claim's lock and its outcome down with it, or leave the lock held
// with nothing left to let go of it.
//
// The owner holds the request's lock from the claim, records the outcome once there is one, and tells the app:
// - an outcome the record holds: the lock goes at once, and any page can tell the app again from the record;
// - an outcome storage refuses: it is only here, so the lock stays held while it is told. While a page shows the owner,
//   the reader can tell the app again from there; once none does, the owner tries a bounded number of times more, then
//   lets go. A page that takes the lock after that finds the claim record without an outcome, and calls it unknown.
// Once the app has been told, the record says so (with the outcome if it fits by then) and the lock goes.
// A page subscribes to the owner to show it; a page opened later in the same document finds it and subscribes too.
// Unmounting a page only unsubscribes it.
import {
  forgetRelayedSubmission,
  markRelayedSubmissionDelivered,
  settleRelayedSubmission,
  type Settlement,
  type SubmissionClaim,
  type SubmissionOutcome,
} from "./auth-relayed-submissions";

export type OwnerDelivery = "pending" | "delivering" | "delivered" | "failed";

export type Abandonment = "answered" | "released";

export type OwnerView = {
  sender: string;
  settlement: Settlement | null;
  delivery: OwnerDelivery;
  abandoned: Abandonment | null;
};

export type SubmissionOwner = {
  view: () => OwnerView;
  subscribe: (listener: (view: OwnerView) => void) => () => void;
  settle: (settlement: Settlement) => void;
  deliver: () => void;
  abandon: (why?: Abandonment) => void;
};

export type Deliver = (sender: string, outcome: SubmissionOutcome) => Promise<boolean>;

const OWNER_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];

const owners = new Map<string, { owner: SubmissionOwner; end: () => void }>();

export function submissionOwner(requestId: string): SubmissionOwner | null {
  return owners.get(requestId)?.owner ?? null;
}

export function forgetSubmissionOwners(): void {
  for (const { end } of owners.values()) end();
  owners.clear();
}

export function ownSubmission(
  requestId: string,
  claim: SubmissionClaim,
  sender: string,
  deliver: Deliver,
  retryDelaysMs: readonly number[] = OWNER_RETRY_DELAYS_MS,
): SubmissionOwner {
  let settlement: Settlement | null = null;
  let recorded = false;
  let delivery: OwnerDelivery = "pending";
  let held = true;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let ended = false;
  let abandoned: Abandonment | null = null;
  const listeners = new Set<(view: OwnerView) => void>();

  const view = (): OwnerView => ({ sender, settlement, delivery, abandoned });
  const notify = () => {
    const current = view();
    for (const listener of [...listeners]) listener(current);
  };
  const letGo = () => {
    if (held) claim.release();
    held = false;
  };
  const finish = () => {
    letGo();
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    if (owners.get(requestId)?.owner === owner) owners.delete(requestId);
  };

  const whileUnshown = () => {
    if (ended || listeners.size > 0 || delivery !== "failed" || retryTimer !== null) return;
    if (retries >= retryDelaysMs.length) {
      finish();
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retries += 1;
      void attempt();
    }, retryDelaysMs[retries]);
  };

  const attempt = async () => {
    if (ended || !settlement || delivery === "delivering" || delivery === "delivered") return;
    delivery = "delivering";
    notify();
    const told = await deliver(sender, settlement.outcome).catch(() => false);
    if (ended) return;
    if (told) {
      markRelayedSubmissionDelivered(requestId, settlement);
      delivery = "delivered";
      finish();
      notify();
      return;
    }
    delivery = "failed";
    notify();
    whileUnshown();
  };

  const owner: SubmissionOwner = {
    view,
    subscribe: (listener) => {
      listeners.add(listener);
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      return () => {
        listeners.delete(listener);
        whileUnshown();
      };
    },
    settle: (next) => {
      if (ended || settlement || abandoned) return;
      settlement = next;
      recorded = settleRelayedSubmission(requestId, next);
      if (recorded) letGo();
      notify();
      void attempt();
    },
    deliver: () => {
      void attempt();
    },
    abandon: (why = "released") => {
      if (ended || settlement || abandoned) return;
      abandoned = why;
      forgetRelayedSubmission(requestId);
      finish();
      notify();
    },
  };
  const end = () => {
    ended = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    letGo();
    listeners.clear();
  };
  owners.set(requestId, { owner, end });
  return owner;
}
