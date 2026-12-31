// What an email account has sent on Ethereum from this browser, kept per account in localStorage
// (`dcl:shop:eth-sends:v1:<account>`) so a closed dialog, another tab or a reload finds it again. A record is written
// after its transaction is signed and before it is broadcast, so a send whose answer was lost is still known by its
// hash and nonce, and never signed again at a fresh nonce. A record holds the step, hash, nonce, most fee and time:
// never the signed transaction, which is a live authorization until it is mined. Two records may hold one nonce: a step
// the network never got is replaced at its own nonce, so at most one of the two can be mined.
import type { Hex } from "viem";

import type { EthereumChainId, SendStep } from "@shop/market/lib/sendIntent";

/** How a record ended, once known: mined (`success`, `reverted`), replaced at its nonce, or never sent. */
export type RecordOutcome = "success" | "reverted" | "dropped" | "refused";

export type SendRecord = {
  /** The purchase it belongs to (`purchaseKey`). */
  purchase: string;
  /** The token a trade gives, as `<contract>:<id>`: an order's is in `purchase`, and a record from before this has none. */
  token?: string;
  step: SendStep;
  /** The confirmation it was sent under: one per confirmed intent. */
  attempt: string;
  hash: Hex;
  nonce: number;
  /** The most it could cost, ETH wei, as a decimal string. */
  maxFee: string;
  /** The most and the tip it offered per gas, wei, as decimal strings: what takes its place has to offer more. */
  feePerGas?: string;
  tipPerGas?: string;
  sentAt: number;
  outcome?: RecordOutcome;
  /** The fee it cost once mined, ETH wei, as a decimal string. */
  fee?: string;
  /** The block it was mined in, as a decimal string: a success always has it. */
  block?: string;
  /** The purchase's price as its review showed it, MANA wei, as a decimal string: the purchase step's, once it was sent. */
  price?: string;
  /** A rent's: the listing's signer and nonces, its days, and the time of the block the review that sent it read, in seconds. */
  signer?: string;
  nonces?: string[];
  days?: string;
  pinnedAt?: string;
  /** The order that its receipt says an older listing's removal took down, by its id: the call names only the token. */
  removed?: string;
  /** When this browser learned how it ended, which can be long after it was sent: every outcome read from the chain has it. */
  settledAt?: number;
  /** The buyer put away this step, which the network lost: no page brings it up by itself. It counts for all else. */
  dismissed?: boolean;
};

/** An account's records. An unreadable history is never an empty one: what a send is decided on is read whole or not at all. */
export interface RecordStore {
  /** Every record, or a throw when the history, or anything in it, can't be read. */
  read(account: string): SendRecord[];
  /** The records that can be read, for a screen to show. Never what a send is decided on. */
  show(account: string): SendRecord[];
  /** Keeps `records`, or throws. */
  write(account: string, records: readonly SendRecord[]): void;
}

/** What is kept can't be read: the storage is blocked or missing, or holds something that is no list of records. */
export class RecordsUnreadableError extends Error {
  override name = "RecordsUnreadableError";
  constructor() {
    super("This browser can't read what it kept of this account's purchases.");
  }
}

/** Records older than this, counted from how they ended once known, are dropped: they no longer matter to any screen. */
export const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const key = (account: string) => `dcl:shop:eth-sends:v1:${account.toLowerCase()}`;
const HASH = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^\d+$/;
const OUTCOMES: ReadonlySet<string> = new Set<RecordOutcome>(["success", "reverted", "dropped", "refused"]);

/**
 * The v1 shape is frozen: an entry this can't read stops the account's sends in this browser, so a build that asked more
 * of a record would lock out everyone who has an older one. A new field is optional, or goes under a new key whose
 * reader still reads this one.
 */
function isRecord(value: unknown): value is SendRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.purchase === "string" &&
    (r.token === undefined || typeof r.token === "string") &&
    (r.step === "reset" || r.step === "approve" || r.step === "buy") &&
    typeof r.attempt === "string" &&
    r.attempt !== "" &&
    typeof r.hash === "string" &&
    HASH.test(r.hash) &&
    Number.isSafeInteger(r.nonce) &&
    (r.nonce as number) >= 0 &&
    typeof r.maxFee === "string" &&
    DECIMAL.test(r.maxFee) &&
    (r.feePerGas === undefined || (typeof r.feePerGas === "string" && DECIMAL.test(r.feePerGas))) &&
    (r.tipPerGas === undefined || (typeof r.tipPerGas === "string" && DECIMAL.test(r.tipPerGas))) &&
    (r.signer === undefined || (typeof r.signer === "string" && /^0x[0-9a-f]{40}$/.test(r.signer))) &&
    (r.nonces === undefined || (Array.isArray(r.nonces) && r.nonces.length === 3 && r.nonces.every((n) => typeof n === "string" && DECIMAL.test(n)))) &&
    (r.days === undefined || (typeof r.days === "string" && DECIMAL.test(r.days))) &&
    (r.pinnedAt === undefined || (typeof r.pinnedAt === "string" && DECIMAL.test(r.pinnedAt))) &&
    (r.removed === undefined || (typeof r.removed === "string" && HASH.test(r.removed))) &&
    typeof r.sentAt === "number" &&
    (r.dismissed === undefined || typeof r.dismissed === "boolean") &&
    (r.outcome === undefined || (typeof r.outcome === "string" && OUTCOMES.has(r.outcome))) &&
    (r.fee === undefined || (typeof r.fee === "string" && DECIMAL.test(r.fee))) &&
    (r.price === undefined || (typeof r.price === "string" && DECIMAL.test(r.price))) &&
    (r.settledAt === undefined ? r.outcome === undefined || r.outcome === "refused" : typeof r.settledAt === "number") &&
    (r.block === undefined ? r.outcome !== "success" : typeof r.block === "string" && DECIMAL.test(r.block))
  );
}

const young = (record: { sentAt: number; settledAt?: number }, now: number): boolean => now - (record.settledAt ?? record.sentAt) < RECORD_TTL_MS;

/**
 * The records younger than the TTL in what was kept. Something that doesn't read as one could be a step still on its
 * way, so it makes the whole unreadable, unless it is old enough to be dropped anyway.
 */
export function liveRecords(raw: unknown, now: number): SendRecord[] {
  if (!Array.isArray(raw)) throw new RecordsUnreadableError();
  return raw.filter((r): r is SendRecord => {
    if (isRecord(r)) return young(r, now);
    const times = [(r as Partial<SendRecord> | null)?.sentAt, (r as Partial<SendRecord> | null)?.settledAt].filter((t) => t !== undefined);
    if (times.length > 0 && times.every((t) => typeof t === "number" && now - t >= RECORD_TTL_MS)) return false;
    throw new RecordsUnreadableError();
  });
}

/**
 * The browser's store. Only a key that isn't there is an empty history, and what this page has read or written stays
 * known to it when the browser loses it: with the site's data cleared, a step on its way is still followed, and still
 * refuses a second one beside it, until the page is closed. The next write keeps it again.
 */
export function localRecordStore(now: () => number = Date.now): RecordStore {
  const seen = new Map<string, readonly SendRecord[]>();
  const withSeen = (account: string, kept: SendRecord[]): SendRecord[] => {
    const hashes = new Set(kept.map((r) => r.hash));
    const all = [...kept, ...(seen.get(key(account)) ?? []).filter((r) => !hashes.has(r.hash) && young(r, now()))];
    seen.set(key(account), all);
    return all;
  };
  const storage = (): Storage => {
    const found = globalThis.localStorage as Storage | undefined;
    if (!found) throw new RecordsUnreadableError();
    return found;
  };
  return {
    read(account) {
      const raw = storage().getItem(key(account));
      if (raw === null) return withSeen(account, []);
      let kept: unknown;
      try {
        kept = JSON.parse(raw);
      } catch {
        throw new RecordsUnreadableError();
      }
      return withSeen(account, liveRecords(kept, now()));
    },
    show(account) {
      try {
        const kept: unknown = JSON.parse(storage().getItem(key(account)) ?? "[]");
        return withSeen(account, Array.isArray(kept) ? kept.filter((r): r is SendRecord => isRecord(r) && young(r, now())) : []);
      } catch {
        return withSeen(account, []);
      }
    },
    write(account, records) {
      // One that wouldn't read back would lock the account out, so it is never written.
      if (!records.every(isRecord)) throw new RecordsUnreadableError();
      const text = JSON.stringify(records.filter((r) => young(r, now())));
      const kept = storage();
      kept.setItem(key(account), text);
      // A storage that takes a write and keeps nothing is no record: the sender signs only over one that is there.
      if (kept.getItem(key(account)) !== text) throw new Error("This browser can't keep a record of the purchase, so nothing was sent.");
      seen.set(key(account), [...records]);
    },
  };
}

/** The one store of this page: whoever sends and whoever shows share what it has seen. */
export const pageRecords: RecordStore = localRecordStore();

/** The records of one purchase, oldest first. */
export function recordsOf(records: readonly SendRecord[], purchase: string): SendRecord[] {
  return records.filter((r) => r.purchase === purchase).sort((a, b) => a.sentAt - b.sentAt);
}

/** A record whose outcome isn't known yet: on its way, or unconfirmed. */
export const unresolved = (record: SendRecord): boolean => record.outcome === undefined;

/**
 * The least a transaction may offer per gas to take the place of `lost` ones at their nonce: an eighth more than each, on
 * both fees, or a node that still has one of them keeps that one. Null when none of them tells what it offered.
 */
export function feeFloor(lost: readonly SendRecord[]): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null {
  const more = (offered: string) => (BigInt(offered) * 9n + 7n) / 8n;
  return lost.reduce<ReturnType<typeof feeFloor>>((floor, { feePerGas, tipPerGas }) => {
    if (feePerGas === undefined || tipPerGas === undefined) return floor;
    const [fee, tip] = [more(feePerGas), more(tipPerGas)];
    return { maxFeePerGas: floor && floor.maxFeePerGas > fee ? floor.maxFeePerGas : fee, maxPriorityFeePerGas: floor && floor.maxPriorityFeePerGas > tip ? floor.maxPriorityFeePerGas : tip };
  }, null);
}

/** A record of a purchase on `chainId`: nonces are the chain's, so only those count together. */
export const onChain = (record: SendRecord, chainId: EthereumChainId): boolean => record.purchase.startsWith(`${chainId}:`);

/** Keeps with the record `hash` the price its review showed. Call it holding the account's send lock. */
export function notePrice(store: RecordStore, account: string, hash: Hex, price: bigint): void {
  const records = store.read(account);
  if (records.some((r) => r.hash === hash)) store.write(account, records.map((r) => (r.hash === hash ? { ...r, price: price.toString() } : r)));
}

/** Marks as dismissed the steps of `purchase` with no known end. Call it holding the account's send lock. */
export function dismissRecords(store: RecordStore, account: string, purchase: string): void {
  store.write(account, store.read(account).map((r) => (r.purchase === purchase && unresolved(r) ? { ...r, dismissed: true } : r)));
}

/** The newest block a step of the account succeeded in, of any purchase: what is read next must be there or past it. */
export function minedFloor(records: readonly SendRecord[], chainId: EthereumChainId): bigint {
  return records.reduce((newest, r) => {
    const block = onChain(r, chainId) && r.outcome === "success" && r.block !== undefined ? BigInt(r.block) : 0n;
    return block > newest ? block : newest;
  }, 0n);
}

/**
 * Writes how each of `settled` ended over the record with its hash, in the records as they stand now: one another tab
 * wrote meanwhile is kept, and one that is no longer unresolved isn't touched. Call it holding the account's send lock.
 */
export function settleRecords(store: RecordStore, account: string, settled: readonly SendRecord[]): void {
  const ends = new Map(settled.filter((r) => !unresolved(r)).map((r) => [r.hash, r]));
  const records = store.read(account);
  if (!records.some((r) => unresolved(r) && ends.has(r.hash))) return;
  store.write(
    account,
    records.map((r) => {
      const end = unresolved(r) ? ends.get(r.hash) : undefined;
      return end ? { ...r, outcome: end.outcome, ...(end.fee !== undefined ? { fee: end.fee } : {}), ...(end.block !== undefined ? { block: end.block } : {}), ...(end.settledAt !== undefined ? { settledAt: end.settledAt } : {}), ...(end.removed !== undefined ? { removed: end.removed } : {}) } : r;
    }),
  );
}
