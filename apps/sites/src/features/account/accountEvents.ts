/**
 * The Account pages' events, sent to the Sites Segment source with the names the account site has always sent.
 * The member's wallet goes only as `userId`, never in a property; reporting never throws.
 */
import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track, type TrackContext } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";

import { ACCOUNT_COPY } from "./copy";

type Session = () => Promise<{ sid: string; userId?: string } | null>;

/** The Sites-source context once the session is known, or null when nothing may be sent. */
async function accountContext(session: Session): Promise<TrackContext | null> {
  try {
    const found = await session();
    if (!found) return null;
    const user = trackedUserDropped() ? "" : (found.userId ?? "");
    return { sid: found.sid, ...(user ? { userId: user } : {}) };
  } catch {
    return null;
  }
}

/** Runs `emit` with the context; a report never throws. */
async function send(context: Promise<TrackContext | null>, emit: (ctx: TrackContext) => void): Promise<void> {
  try {
    const ctx = await context;
    if (ctx) emit(ctx);
  } catch {
    // Dropped.
  }
}

/** A wallet card's Buy was pressed on `/account/wallets`. */
export function reportBuyManaOpened(session: Session = lookupSession): Promise<void> {
  return send(accountContext(session), (ctx) => track("Open BUY MANA modal", {}, ctx));
}

const DELETION_MESSAGES = new Set<string>(Object.values(ACCOUNT_COPY.magicDeletion));

/** The failure as the page words it; any other error's own text is not sent. */
function deletionErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return DELETION_MESSAGES.has(message) ? message : "Unknown error";
}

/** One deletion attempt's outcome, sent with the session its request was sent with. */
export type DeleteAccountReport = { succeeded(): Promise<void>; failed(error: unknown): Promise<void> };

/** Sends `Delete Account Request` for a confirmed deletion and returns the reporter of how it ended. */
export function reportDeleteAccountRequest(session: Session = lookupSession): DeleteAccountReport {
  // Read once: the sign-out that follows a deletion must not leave its outcome without the account.
  const context = accountContext(session);
  void send(context, (ctx) => track("Delete Account Request", {}, ctx));
  return {
    succeeded: () => send(context, (ctx) => track("Delete Account Success", {}, ctx)),
    failed: (error) => send(context, (ctx) => track("Delete Account Failure", { error: deletionErrorText(error) }, ctx)),
  };
}
