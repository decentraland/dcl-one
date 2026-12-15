// What an email account has sent on Ethereum from this browser, kept per account in localStorage
// (`dcl:shop:eth-sends:v1:<account>`) so a closed dialog, another tab or a reload finds it again. A record is written
// after its transaction is signed and before it is broadcast, so a send whose answer was lost is still known by its
// hash and nonce, and never signed again at a fresh nonce. A record holds the step, hash, nonce, most fee and time:
// never the signed transaction, which is a live authorization until it is mined.
import type { Hex } from "viem";

import type { SendStep } from "@shop/market/lib/sendIntent";

/** How a record ended, once known: mined (`success`, `reverted`), replaced at its nonce, or never sent. */
export type RecordOutcome = "success" | "reverted" | "dropped" | "refused";

export type SendRecord = {
  /** The purchase it belongs to (`purchaseKey`). */
  purchase: string;
  step: SendStep;
  hash: Hex;
  nonce: number;
  /** The most it could cost, ETH wei, as a decimal string. */
  maxFee: string;
  sentAt: number;
  outcome?: RecordOutcome;
  /** The fee it cost once mined, ETH wei, as a decimal string. */
  fee?: string;
};

export interface RecordStore {
  read(account: string): SendRecord[];
  write(account: string, records: readonly SendRecord[]): void;
}

/** Records older than this are dropped: their outcome no longer matters to any screen. */
export const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const key = (account: string) => `dcl:shop:eth-sends:v1:${account.toLowerCase()}`;
const HASH = /^0x[0-9a-f]{64}$/;
const OUTCOMES: ReadonlySet<string> = new Set<RecordOutcome>(["success", "reverted", "dropped", "refused"]);

function isRecord(value: unknown): value is SendRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.purchase === "string" &&
    (r.step === "reset" || r.step === "approve" || r.step === "buy") &&
    typeof r.hash === "string" &&
    HASH.test(r.hash) &&
    Number.isSafeInteger(r.nonce) &&
    (r.nonce as number) >= 0 &&
    typeof r.maxFee === "string" &&
    /^\d+$/.test(r.maxFee) &&
    typeof r.sentAt === "number" &&
    (r.outcome === undefined || (typeof r.outcome === "string" && OUTCOMES.has(r.outcome))) &&
    (r.fee === undefined || (typeof r.fee === "string" && /^\d+$/.test(r.fee)))
  );
}

/** Keeps what reads as a record and is younger than the TTL; anything else in the key is dropped, never trusted. */
export function liveRecords(raw: unknown, now: number): SendRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is SendRecord => isRecord(r) && now - r.sentAt < RECORD_TTL_MS);
}

/** The browser's store. A storage that can't be read or written reads as empty and writes nothing. */
export function localRecordStore(now: () => number = Date.now): RecordStore {
  return {
    read(account) {
      try {
        const raw = globalThis.localStorage?.getItem(key(account));
        return raw ? liveRecords(JSON.parse(raw), now()) : [];
      } catch {
        return [];
      }
    },
    write(account, records) {
      try {
        globalThis.localStorage?.setItem(key(account), JSON.stringify(liveRecords(records, now())));
      } catch {
        // A full or blocked storage keeps nothing; the sender then refuses to sign, since a record must exist first.
        throw new Error("This browser can't keep a record of the purchase, so nothing was sent.");
      }
    },
  };
}

/** The records of one purchase, oldest first. */
export function recordsOf(records: readonly SendRecord[], purchase: string): SendRecord[] {
  return records.filter((r) => r.purchase === purchase).sort((a, b) => a.sentAt - b.sentAt);
}

/** A record whose outcome isn't known yet: on its way, or unconfirmed. */
export const unresolved = (record: SendRecord): boolean => record.outcome === undefined;

/**
 * Writes how `settled` ended over the record with its hash, in the records as they stand now, so one written meanwhile
 * by another tab is kept. Call it holding the account's send lock.
 */
export function settleRecord(store: RecordStore, account: string, settled: SendRecord): void {
  const records = store.read(account);
  if (!records.some((r) => r.hash === settled.hash && unresolved(r))) return;
  store.write(account, records.map((r) => (r.hash === settled.hash ? settled : r)));
}
