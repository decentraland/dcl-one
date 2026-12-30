// Sets a NAME the account owns as its avatar's name: its active profile again, with that one change, signed with the session's
// own key. The rest of the profile goes back as it was read.
import type { AuthIdentity } from "../auth/types";
import { DeploymentRefused } from "./deployment";
import { isCurrentSession, profileName, readProfile, sendProfile, signProfile, type Profile } from "./initial-profile";

export type AssignNameResult =
  /** The account's profile carries the NAME. */
  | "assigned"
  /** The session ended, is about to, or is another account's: nothing was sent. */
  | "session"
  /** The profile isn't the one the buyer was shown: they are asked again over the new one. */
  | "changed"
  /** The content server doesn't see the NAME as the account's yet. */
  | "not-ready"
  /** The avatar wears something the account no longer owns, and the content server takes no profile that does. */
  | "worn"
  /** Sent, and what the profile says now couldn't be told. */
  | "unconfirmed"
  | "failed";

/** The session's key must outlive the request. */
const SESSION_MARGIN_MS = 60_000;
/** The content server reads ownership a little behind the chain, and takes one profile per account every 3 seconds. */
const RETRY = { everyMs: 6_000, forMs: 60_000 };
/** How far ahead of its own clock the content server takes a profile. */
const AHEAD_MS = 15 * 60_000;
const READ_BACK = { times: 3, everyMs: 1_500 };

type Deps = { wait?(ms: number): Promise<void>; now?(): number };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Same values whatever order their keys come in: the server may write them back in another. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(x).filter((k) => x[k] !== undefined);
  return keys.length === Object.keys(y).filter((k) => y[k] !== undefined).length && keys.every((k) => sameJson(x[k], y[k]));
}

export function claimedName(row: Profile | null): string | null {
  const player = row?.metadata.avatars[0];
  return player?.hasClaimedName === true ? (player.name ?? null) : null;
}

/** The profile's metadata with `name` as the avatar's claimed name, and nothing else of the account's changed. */
function withName(row: Profile, name: string) {
  const old = row.metadata.avatars[0];
  const player: Record<string, unknown> = { ...old, name, hasClaimedName: true, version: (old.version ?? 0) + 1 };
  // Pictures of the avatar under its old name: the server draws its own.
  if (old.avatar && typeof old.avatar === "object") {
    const { snapshots: _, ...avatar } = old.avatar as Record<string, unknown>;
    // One saved before emotes has no list, and the server takes no profile without it.
    avatar.emotes ??= [];
    player.avatar = avatar;
  }
  return { ...row.metadata, avatars: [player] };
}

/**
 * `account` is the one that bought `name`, and `shownId` the profile its owner agreed to change. A profile saved elsewhere
 * meanwhile is never written over: it is read again right before sending, and the server refuses what is older than its own.
 */
export async function assignName(identity: AuthIdentity, account: string, name: string, shownId: string, { wait = sleep, now = Date.now }: Deps = {}): Promise<AssignNameResult> {
  if (!profileName.test(name)) return "failed";
  const pointer = account.toLowerCase();
  const inSession = () => identity.signer.toLowerCase() === pointer && isCurrentSession(identity, SESSION_MARGIN_MS);
  const started = now();
  let stamped = 0;
  let outrun = false;
  for (;;) {
    if (!inSession()) return "session";
    // The server's clock where the page can read it: this device's may be off, and the profile's age is told by it.
    let clock = now();
    let current: Profile | null;
    try {
      current = await readProfile(pointer, undefined, async (input, init) => {
        const res = await fetch(input, init);
        const date = Date.parse(res.headers.get("date") ?? "");
        if (Number.isFinite(date)) clock = date;
        return res;
      });
    } catch {
      return "failed";
    }
    if (!current) return "failed";
    if (claimedName(current) === name) return "assigned";
    if (current.id !== shownId) return "changed";
    // Each try is newer than the one before, so an earlier one that lands late is refused, and than the active profile, which a
    // device whose clock runs ahead may have saved.
    const timestamp = (stamped = Math.max(clock, stamped + 1_000, (current.timestamp ?? 0) + 1));
    if (timestamp > clock + AHEAD_MS) {
      // Too far ahead for the server to take: once more, and no further.
      if (outrun) return "failed";
      outrun = true;
      await wait(RETRY.everyMs);
      continue;
    }
    const metadata = withName(current, name);
    const signed = await signProfile(identity, metadata, timestamp);

    /** What the profile says now that this one was sent: `before` while it is still the one from before, `unread` when no read answers. */
    const readBack = async (before: AssignNameResult, unread = before): Promise<AssignNameResult> => {
      let end = unread;
      for (let i = 0; i < READ_BACK.times; i++) {
        if (i) await wait(READ_BACK.everyMs);
        const row = await readProfile(pointer).catch(() => undefined);
        if (row === undefined) continue;
        if (row?.id === shownId) {
          end = before;
          continue;
        }
        return row && (row.id === signed.built.entityId || sameJson(row.metadata, metadata)) ? "assigned" : "unconfirmed";
      }
      return end;
    };

    try {
      const latest = await readProfile(pointer);
      if (latest?.id !== shownId) return claimedName(latest) === name ? "assigned" : "changed";
    } catch {
      return "failed";
    }
    if (!inSession()) return "session";
    try {
      await sendProfile(identity, signed);
    } catch (error) {
      const refused = error instanceof DeploymentRefused ? error : null;
      // No answer, or a gateway's: it may have been stored.
      if (!refused || (refused.status >= 500 && refused.status !== 503)) return readBack("unconfirmed");
      // Mostly a refusal, but a write that ran out of time answers it too, stored or not.
      if (refused.status === 503) return readBack("failed", "unconfirmed");
      if (/following names .*not owned/is.test(refused.detail)) {
        if (now() - started + RETRY.everyMs > RETRY.forMs) return "not-ready";
        await wait(RETRY.everyMs);
        continue;
      }
      if (/following items .*not owned/is.test(refused.detail)) return "worn";
      if (/newer entity/i.test(refused.detail)) {
        if (outrun) return "failed";
        outrun = true;
        await wait(RETRY.everyMs);
        continue;
      }
      // An earlier try's, or another page's, may be what fills the limit.
      if (refused.status === 429 || /rate limited/i.test(refused.detail)) return readBack("failed");
      return "failed";
    }
    return readBack("unconfirmed");
  }
}
