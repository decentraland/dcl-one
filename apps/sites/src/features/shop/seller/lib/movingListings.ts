// The creations whose old MANA listing is being taken down to list them in the Shop, kept per account in this browser until
// they are listed. An import can stop halfway (another account, a closed tab, a lost answer, a failed signature), and then
// nothing the Shop reads says the item is no longer for sale: these records do. Each attempt writes a key of its own and a
// listing seen to come down one more, so no tab or attempt erases what another one left.
// An attempt whose cancellation may have gone out also holds that old listing: an email account's in-app signer sends
// nothing more for it (`cancellationPending`) until it is seen to come down, or the attempt is known not to have sent it.
// Telling its creator, or listing the item again, settles the message and keeps that hold.

import { useSyncExternalStore } from "react";

const PREFIX = "dcl-shop-moving-listing:v1:";

/** An old listing, by its trade, and the item it sells. */
export type OldListing = { id: string; name: string; contractAddress: string; itemId: string };

type Stored = OldListing & {
  /** Seen to come down, and when. Without it, an attempt whose cancellation may have gone out. */
  downAt?: number;
  /** Its item was listed again, or its creator was told: nothing more to say. One that came down is still nothing to import. */
  told?: boolean;
};

export type MovingListing = OldListing & { state: "sent" | "removed"; downAt: number; told: boolean };

const NONE: readonly MovingListing[] = [];
const listeners = new Set<() => void>();
/** What the browser refused to keep, held for this page: a record's text, or null for a removed one. */
const unsaved = new Map<string, string | null>();
const seen = new Map<string, { text: string; rows: readonly MovingListing[] }>();

const accountPrefix = (account: string) => `${PREFIX}${account.toLowerCase()}:`;
const attemptKey = (account: string, id: string, attempt: string) => `${accountPrefix(account)}${id}:attempt:${attempt}`;
const downKey = (account: string, id: string) => `${accountPrefix(account)}${id}:down`;

function parse(text: string): Stored | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null;
    const named = !!v && typeof v === "object" && ["id", "name", "contractAddress", "itemId"].every((k) => typeof v[k] === "string");
    return named && (v.downAt === undefined || typeof v.downAt === "number") ? (v as Stored) : null;
  } catch {
    return null;
  }
}

/** An account's keys and texts as any tab last wrote them, in the keys' order. */
function kept(account: string): [string, string][] {
  const prefix = accountPrefix(account);
  const texts = new Map<string, string | null>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) texts.set(key, localStorage.getItem(key));
    }
  } catch {
    // Nothing kept: what this page holds, if anything.
  }
  for (const [key, text] of unsaved) if (key.startsWith(prefix)) texts.set(key, text);
  return [...texts].filter((e): e is [string, string] => e[1] !== null).sort(([a], [b]) => a.localeCompare(b));
}

/** An account's old listings, one each, by name: the same array while nothing changed. One seen to come down is down, whatever any attempt says. */
export function movingListings(account: string): readonly MovingListing[] {
  const prefix = accountPrefix(account);
  const texts = kept(account);
  const text = JSON.stringify(texts);
  const before = seen.get(prefix);
  if (before?.text === text) return before.rows;
  const byId = new Map<string, MovingListing>();
  for (const [, t] of texts) {
    const r = parse(t);
    if (!r) continue;
    const before = byId.get(r.id);
    if (before && r.downAt === undefined) {
      // Every attempt it may have gone out with has to be told: one that was says nothing of the next.
      if (before.state === "sent" && !r.told) byId.set(r.id, { ...before, told: false });
      continue;
    }
    const { id, name, contractAddress, itemId, downAt, told } = r;
    byId.set(id, { id, name, contractAddress, itemId, state: downAt === undefined ? "sent" : "removed", downAt: downAt ?? 0, told: told === true });
  }
  const rows = byId.size > 0 ? [...byId.values()].sort((a, b) => a.name.localeCompare(b.name)) : NONE;
  seen.set(prefix, { text, rows });
  return rows;
}

/** Whether the browser kept it, and not just this page. */
function write(key: string, record: Stored | null): boolean {
  const text = record && JSON.stringify(record);
  try {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
    unsaved.delete(key);
    return true;
  } catch {
    unsaved.set(key, text);
    return false;
  }
}
const tell = () => {
  for (const l of listeners) l();
};

/** Every key of these old listings but `except`. */
function drop(account: string, ids: ReadonlySet<string>, except?: string): void {
  for (const [key, text] of kept(account)) {
    const id = parse(text)?.id;
    if (id !== undefined && ids.has(id) && key !== except) write(key, null);
  }
}

/** This attempt's cancellation may have gone out. */
export function cancellationMayBeSent(account: string, attempt: string, { id, name, contractAddress, itemId }: OldListing): void {
  write(attemptKey(account, id, attempt), { id, name, contractAddress, itemId });
  tell();
}

/** This attempt's didn't. What any other one left stays. */
export function cancellationNotSent(account: string, attempt: string, id: string): void {
  write(attemptKey(account, id, attempt), null);
  tell();
}

/** It was seen to come down, which settles every attempt. `told`: its item is for sale again, so there is nothing to say. */
export function oldListingDown(account: string, { id, name, contractAddress, itemId }: OldListing, told = false): void {
  const key = downKey(account, id);
  // Until the browser keeps this one, what the attempts left is all that outlives the page.
  if (write(key, { id, name, contractAddress, itemId, downAt: Date.now(), told })) drop(account, new Set([id]), key);
  tell();
}

/**
 * Their items are for sale again, or their creator read about them. One seen to come down is still not there to import,
 * and one whose cancellation may have gone out is still held (`cancellationPending`): only what is said of it ends.
 */
export function settleMoving(account: string, which: (listing: MovingListing) => boolean): void {
  const rows = movingListings(account).filter(which);
  for (const { id, name, contractAddress, itemId, downAt } of rows.filter((m) => m.state === "removed")) write(downKey(account, id), { id, name, contractAddress, itemId, downAt, told: true });
  const sent = new Set(rows.filter((m) => m.state === "sent").map((m) => m.id));
  for (const [key, text] of kept(account)) {
    const r = parse(text);
    if (r && r.downAt === undefined && sent.has(r.id)) write(key, { ...r, told: true });
  }
  if (rows.length > 0) tell();
}

/**
 * Whether an attempt's cancellation of this old listing may have gone out with no word of how it ended: until it is seen to
 * come down, or that attempt is known not to have sent it, nothing more is sent for it. What the list or a read of the old
 * listing says doesn't end it: either may lag behind the chain.
 */
export function cancellationPending(account: string, id: string): boolean {
  return movingListings(account).some((m) => m.id === id && m.state === "sent");
}

/** Whether this old listing was seen to come down, here or in another tab: nothing is ever sent to take it down again. */
export function seenDown(account: string, id: string): boolean {
  return movingListings(account).some((m) => m.id === id && m.state === "removed");
}

/** The settled ones seen to come down that the server's list no longer holds: `ids`, as read at `readAt`. */
export function forgetSettled(account: string, ids: readonly string[], readAt: number): void {
  const gone = movingListings(account).filter((m) => m.state === "removed" && m.told && m.downAt < readAt && !ids.includes(m.id));
  if (gone.length === 0) return;
  drop(account, new Set(gone.map((m) => m.id)));
  tell();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  window.addEventListener("storage", l);
  return () => {
    listeners.delete(l);
    window.removeEventListener("storage", l);
  };
}

/** The account's old listing whose coming down another tab wrote or cleaned up, as the event itself tells it. */
function downTold(account: string, e: StorageEvent): string[] {
  try {
    if (e.storageArea !== localStorage) return [];
  } catch {
    return [];
  }
  const told = [e.oldValue, e.newValue].map((text) => (text === null ? null : parse(text)));
  return told.flatMap((r) => (r?.downAt !== undefined && e.key === downKey(account, r.id) ? [r.id] : []));
}

/**
 * Calls `onDown` with the old listings seen to come down, now and on every change this page or another tab makes, until
 * the returned function is called: a dialog remembers what it saw, so a later cleanup of those records doesn't make one
 * actionable again. Another tab's change is read from its event too: a page in the background can get it once that tab
 * already cleaned the record up.
 */
export function watchDown(account: string, onDown: (ids: readonly string[]) => void): () => void {
  const read = () => onDown(movingListings(account).filter((m) => m.state === "removed").map((m) => m.id));
  const hear = (e: StorageEvent) => {
    const ids = downTold(account, e);
    if (ids.length > 0) onDown(ids);
  };
  read();
  const unsubscribe = subscribe(read);
  window.addEventListener("storage", hear);
  return () => {
    unsubscribe();
    window.removeEventListener("storage", hear);
  };
}

export function useMovingListings(account: string | null): readonly MovingListing[] {
  return useSyncExternalStore(
    subscribe,
    () => (account ? movingListings(account) : NONE),
    () => NONE,
  );
}
