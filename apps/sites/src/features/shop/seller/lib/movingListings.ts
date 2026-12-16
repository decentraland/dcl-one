// The creations whose old MANA listing is being taken down to list them in the Shop, kept per account in this browser until
// they are listed. An import can stop halfway (another account, a closed tab, a failed signature), and then nothing the Shop
// reads says the item is no longer for sale: these records do.

import { useSyncExternalStore } from "react";

const KEY = "dcl-shop-moving-listings:v1";

export type MovingListing = {
  /** The old listing's trade. */
  id: string;
  name: string;
  contractAddress: string;
  itemId: string;
};

const NONE: readonly MovingListing[] = [];
const listeners = new Set<() => void>();
/** What this page holds when the browser keeps nothing. */
let unsaved: string | null = null;
let read: { raw: string | null; value: Record<string, MovingListing[]> } = { raw: null, value: {} };

const isRecord = (v: unknown): v is MovingListing =>
  !!v && typeof v === "object" && (["id", "name", "contractAddress", "itemId"] as const).every((k) => typeof (v as Record<string, unknown>)[k] === "string");

/** The records as last written by any tab: the same object while nothing changed. */
function all(): Record<string, MovingListing[]> {
  let raw = unsaved;
  try {
    raw ??= localStorage.getItem(KEY);
  } catch {
    // Nothing kept: what this page holds, if anything.
  }
  if (raw === read.raw) return read.value;
  let value: Record<string, MovingListing[]> = {};
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      value = Object.fromEntries(Object.entries(parsed).flatMap(([account, rows]) => (Array.isArray(rows) ? [[account, rows.filter(isRecord)]] : [])));
  } catch {
    // Not ours to read: as if there were none.
  }
  read = { raw, value };
  return value;
}

function write(account: string, change: (rows: readonly MovingListing[]) => MovingListing[]): void {
  const key = account.toLowerCase();
  const { [key]: mine = [], ...others } = all();
  const rows = change(mine);
  const raw = JSON.stringify(rows.length > 0 ? { ...others, [key]: rows } : others);
  try {
    localStorage.setItem(KEY, raw);
    unsaved = null;
  } catch {
    unsaved = raw;
  }
  for (const l of listeners) l();
}

/** Its old listing is about to be taken down. */
export function keepMoving(account: string, listing: MovingListing): void {
  write(account, (rows) => [...rows.filter((r) => r.id !== listing.id), listing]);
}

/** These ones are for sale, still or again, or their creator was told. */
export function forgetMoving(account: string, which: (listing: MovingListing) => boolean): void {
  if ((all()[account.toLowerCase()] ?? NONE).some(which)) write(account, (rows) => rows.filter((r) => !which(r)));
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
    () => (account ? (all()[account.toLowerCase()] ?? NONE) : NONE),
    () => NONE,
  );
}
