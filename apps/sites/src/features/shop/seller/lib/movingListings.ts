// The creations whose old MANA listing is being taken down to list them in the Shop, kept per account in this browser until
// they are listed. An import can stop halfway (another account, a closed tab, a lost answer, a failed signature), and then
// nothing the Shop reads says the item is no longer for sale: these records do. Each one has its own key, so two tabs never
// write over each other's.

import { useSyncExternalStore } from "react";

const PREFIX = "dcl-shop-moving-listing:v1:";

export type MovingListing = {
  /** The old listing's trade. */
  id: string;
  name: string;
  contractAddress: string;
  itemId: string;
  /** `sent`: its cancellation may have gone out, and nobody saw how it ended. `removed`: it was seen to come down. */
  state: "sent" | "removed";
};

const NONE: readonly MovingListing[] = [];
const listeners = new Set<() => void>();
/** What the browser refused to keep, held for this page: a record's text, or null for a removed one. */
const unsaved = new Map<string, string | null>();
const seen = new Map<string, { text: string; rows: readonly MovingListing[] }>();

const accountPrefix = (account: string) => `${PREFIX}${account.toLowerCase()}:`;

function parse(text: string): MovingListing | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null;
    const named = !!v && typeof v === "object" && ["id", "name", "contractAddress", "itemId"].every((k) => typeof v[k] === "string");
    return named && (v.state === "sent" || v.state === "removed") ? (v as MovingListing) : null;
  } catch {
    return null;
  }
}

/** An account's records as any tab last wrote them, by name: the same array while none changed. */
export function movingListings(account: string): readonly MovingListing[] {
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
  const rows = [...texts].sort(([a], [b]) => a.localeCompare(b));
  const text = JSON.stringify(rows);
  const before = seen.get(prefix);
  if (before?.text === text) return before.rows;
  const records = rows.flatMap(([, t]) => (t === null ? [] : (parse(t) ?? [])));
  const next = { text, rows: records.length > 0 ? records.sort((a, b) => a.name.localeCompare(b.name)) : NONE };
  seen.set(prefix, next);
  return next.rows;
}

function write(account: string, id: string, text: string | null): void {
  const key = `${accountPrefix(account)}${id}`;
  try {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, text);
  }
  for (const l of listeners) l();
}

export function keepMoving(account: string, listing: MovingListing): void {
  // Seen to come down once, it is down: a later attempt that isn't sure says less.
  if (listing.state === "sent" && movingListings(account).some((m) => m.id === listing.id && m.state === "removed")) return;
  write(account, listing.id, JSON.stringify(listing));
}

/** These ones are for sale, still or again, or their creator was told. */
export function forgetMoving(account: string, which: (listing: MovingListing) => boolean): void {
  for (const m of movingListings(account)) if (which(m)) write(account, m.id, null);
}

export function useMovingListings(account: string | null): readonly MovingListing[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      window.addEventListener("storage", l);
      return () => {
        listeners.delete(l);
        window.removeEventListener("storage", l);
      };
    },
    () => (account ? movingListings(account) : NONE),
    () => NONE,
  );
}
