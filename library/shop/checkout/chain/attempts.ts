// One request at a time for one thing. A call handed to the relay or to a wallet may still run after its answer is lost, so
// every sender of the Shop goes through `inTurn`: it holds the thing's lock, reads what earlier requests left open, and keeps
// a record of its own before anything goes out. A record goes only once its call can't run any more. The storage and the
// locks are the page's, which its host hands over (`@dcl/one-ui/apps/shop/checkout/chain/attempts`).
import { decodeFunctionData, keccak256, parseAbi, stringToHex } from "viem";

import { type ReviewToken } from "../../model/review";
import type { RefusedCall } from "../lib/relay-refusal";

/** Calls whose effect is on one thing whatever else they say: two of them on it are never both let out. */
const SUBJECTS = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function cancelOrder(address nft, uint256 assetId)",
  "function executeOrder(address nft, uint256 assetId, uint256 price)",
  "function safeExecuteOrder(address nft, uint256 assetId, uint256 price, bytes fingerprint)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function setMinters(address[] minters, bool[] values)",
  "function issueTokens(address[] beneficiaries, uint256[] itemIds)",
]);

/** What `data` acts on. A call of any other kind is one of its own, byte for byte. */
export function callSubject(data: `0x${string}`): string {
  try {
    const { functionName, args } = decodeFunctionData({ abi: SUBJECTS, data });
    switch (functionName) {
      case "approve":
      case "setApprovalForAll":
        return `${functionName}:${args[0]}`.toLowerCase();
      case "cancelOrder":
        return `cancelOrder:${args[0]}:${args[1]}`.toLowerCase();
      case "executeOrder":
      case "safeExecuteOrder":
        return `executeOrder:${args[0]}:${args[1]}`.toLowerCase();
      case "transferFrom":
      case "safeTransferFrom":
        return `transfer:${args[2]}`;
      default:
        return functionName;
    }
  } catch {
    return data.toLowerCase();
  }
}

/** Whether `data` takes a permission away: the one change let out over an earlier one that may still land. */
export function turnsOff(data: `0x${string}`): boolean {
  try {
    const { functionName, args } = decodeFunctionData({ abi: SUBJECTS, data });
    if (functionName === "approve") return args[1] === 0n;
    if (functionName === "setApprovalForAll") return !args[1];
    return functionName === "setMinters" && args[1].length > 0 && args[1].every((on) => !on);
  } catch {
    return false;
  }
}

/** Whether other calls act on the same thing as `data` does: one of any other kind is only ever sent again as itself. */
export const isShared = (data: `0x${string}`): boolean => callSubject(data) !== data.toLowerCase();

/** What has to be the same for a call to go again. An allowance may be of another amount: at one nonce only one of them runs. */
const operationOf = (data: `0x${string}`, reviewed = ""): string =>
  callSubject(data).startsWith("approve:") && !turnsOff(data) ? "approve" : reviewed ? `${keccak256(data)}:${reviewed.toLowerCase()}` : keccak256(data);

/** The thing `call` acts on, for its account on its contract and network. */
export const subjectOf = (call: RefusedCall): string =>
  keccak256(stringToHex(`${call.chainId}:${call.to.toLowerCase()}:${call.from.toLowerCase()}:${callSubject(call.data)}`)).slice(2);

export type Route = "relay" | "wallet";
/** One request that may still run. `nonce`: the relay's, which its signature names, or the wallet transaction's own once learnt. */
export type Attempt = { id: string; route: Route; call: string; nonce?: string; hash?: string; at: number };

const RECORD = "dcl-shop-attempt:v1:";
const REVISION = "dcl-shop-attempt-revision:v1:";
const LOCK = "dcl-shop-attempt-lock:v1:";

/** Whether a stored key moved because a request was made, or ended, for something. */
export const isRevisionKey = (key: string): boolean => key.startsWith(REVISION);

/** Nothing was sent. What it says names no wallet: an email account reads it too. */
export class AttemptError extends Error {}

/** Nothing was sent: this browser can't tell whether an earlier request is over. */
export class AttemptsUnreadableError extends AttemptError {
  override name = "AttemptsUnreadableError";
  constructor(readonly missing: "storage" | "locks") {
    super(
      missing === "storage"
        ? "We can't check if an earlier request is still in progress, so nothing was sent. Allow this site to store data in your browser and try again."
        : "We can't check if an earlier request is still in progress, so nothing was sent. Reload the page and try again, or use another browser.",
    );
  }
}
/** Nothing was sent: another request for the same thing is being made right now, here or in another tab. */
export class AttemptBusyError extends AttemptError {
  override name = "AttemptBusyError";
  constructor() {
    super("Another request for this is still open, here or in another tab. Nothing new was sent.");
  }
}
/** Nothing was sent: an earlier request for the same thing may still run. */
export class AttemptOpenError extends AttemptError {
  override name = "AttemptOpenError";
  /** `check`: reads again whether one may still run, and only that. It sends nothing, and throws when that can't be told. */
  constructor(readonly routes: readonly Route[], readonly check?: () => Promise<boolean>) {
    super("An earlier request for this may still go through, so nothing new was sent. Wait a few minutes before you try again.");
  }
}
/** `AttemptEndedError`'s own words, before where to check what the earlier one did. */
export const EARLIER_ENDED = "An earlier request for this has finished, so nothing new was sent.";
/** Nothing was sent: this found that the earlier request is over, whatever it did, and what it changed has to be read again. */
export class AttemptEndedError extends AttemptError {
  constructor() {
    super(`${EARLIER_ENDED} Check if it went through before you try again.`);
    this.name = "AttemptEndedError";
  }
}
/** Nothing was sent: something else was requested for the same thing since the data being confirmed was read. */
export class AttemptStaleError extends AttemptError {
  constructor() {
    super("This changed since you opened it, so nothing was sent. Review it and try again.");
    this.name = "AttemptStaleError";
  }
}

const unreadable = () => new AttemptsUnreadableError("storage");
const isNonce = (value: unknown) => value === undefined || (typeof value === "string" && /^(0|[1-9]\d{0,77})$/.test(value));
const isHash = (value: unknown) => value === undefined || (typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value));

function decoded(id: string, text: string | null): Attempt {
  let kept: Partial<Attempt> | null = null;
  try {
    kept = JSON.parse(text ?? "") as Partial<Attempt> | null;
  } catch {
    // Unreadable: it may be of a request that went out.
  }
  const { route, call, nonce, hash, at } = kept ?? {};
  if ((route !== "relay" && route !== "wallet") || typeof call !== "string" || typeof at !== "number" || !isNonce(nonce) || !isHash(hash) || (route === "relay" && nonce === undefined)) throw unreadable();
  return { id, route, call, nonce, hash, at };
}
/**
 * What a form knew of every thing's requests when it read its data. A thing whose revision isn't that one any more had
 * another request since, over or not, and what the form shows of it is old. The form's own requests keep it up to date.
 */
export type Seen = {
  of(subject: string): string | null;
  moved(subject: string, revision: string): void;
  /** Whether a request was held back because what the form shows is old: it goes on only from data read again. */
  readonly old: boolean;
  outdate(): void;
};

/** How the chain tells that a request is over. A read that fails throws, or answers false: the request stays open. */
export type AttemptReads = {
  /** The contract's meta-transaction nonce for the account. */
  nonce(): Promise<bigint>;
  /** Whether a wallet's transaction has a receipt, or another took its nonce. */
  over(hash: string, nonce: bigint | null): Promise<boolean>;
};

async function isOver(attempt: Attempt, reads: AttemptReads, nonce: () => Promise<bigint | null>): Promise<boolean> {
  if (attempt.route === "relay") {
    const current = await nonce();
    return current !== null && current > BigInt(attempt.nonce!);
  }
  return attempt.hash !== undefined && (await reads.over(attempt.hash, attempt.nonce === undefined ? null : BigInt(attempt.nonce)).catch(() => false));
}
function once<T>(read: () => Promise<T>): () => Promise<T | null> {
  let answer: Promise<T | null> | undefined;
  return () => (answer ??= read().catch(() => null));
}

export type Opened = {
  sent(hash: string): void;
  /** The nonce of the wallet's own transaction, once a node told it: it still tells that one is over after a reload. */
  learnt(nonce: bigint): void;
  refused(): void;
};

export type Turn = {
  /** The nonce the relayed call has to be signed at: an earlier one's, so that at most one of them runs. */
  nonce: bigint | undefined;
  /** Whether an earlier request may still run beside this one, so that nothing may be paid for. */
  earlier: boolean;
  /** Keeps this request's record, right before it goes out. Throwing, nothing may be sent. `refused`: it proved that it sent nothing. */
  open(nonce?: bigint): Opened;
};

/** What a page keeps its requests in. `storage` and `locks` are null, or throw, where the browser gives none. */
export type AttemptHost = {
  storage(): { readonly length: number; key(index: number): string | null; getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void } | null;
  locks(): { request<T>(name: string, options: { ifAvailable: true }, run: (lock: unknown) => Promise<T>): Promise<T> } | null;
  newId(): string;
  /** A request was held back because what the page shows is old: its data has to be read again. */
  outdated?(): void;
};
type Kept = NonNullable<ReturnType<AttemptHost["storage"]>>;

/** The one set of requests of a page, kept by `host`. */
export function createAttempts(host: AttemptHost) {
  /** Any failure of the storage is one answer: it can't be trusted to know. */
  function stored<T>(use: (storage: Kept) => T): T {
    try {
      const storage = host.storage();
      if (storage) return use(storage);
    } catch {
      // Said below.
    }
    throw unreadable();
  }
  /** Writes and reads back: a browser may drop a write without saying so. */
  const put = (key: string, value: string | null) =>
    stored((storage) => {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
      if (storage.getItem(key) !== value) throw unreadable();
    });
  const keysOf = (prefix: string) =>
    stored((storage) => {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix)) keys.push(key);
      }
      return keys;
    });

  const recordKey = (subject: string, id: string) => `${RECORD}${subject}:${id}`;

  /** Every request for `subject` that may still run. Throws `AttemptsUnreadableError` when that can't be told. */
  const openAttempts = (subject: string): Attempt[] =>
    keysOf(`${RECORD}${subject}:`).map((key) => decoded(key.slice(key.lastIndexOf(":") + 1), stored((storage) => storage.getItem(key))));

  const revisionOf = (subject: string) => stored((storage) => storage.getItem(REVISION + subject));

  /** What this page knows now, for a form that is about to read its data (`Seen`). With `before`, the data it has is from before. */
  function seenNow(before = false): Seen {
    let old = before;
    const seen = new Map<string, string | null>();
    let readable = true;
    try {
      for (const key of keysOf(REVISION)) seen.set(key.slice(REVISION.length), stored((storage) => storage.getItem(key)));
    } catch {
      readable = false;
    }
    return {
      of(subject) {
        if (!readable) throw unreadable();
        if (before) throw new AttemptStaleError();
        return seen.get(subject) ?? null;
      },
      moved: (subject, revision) => void seen.set(subject, revision),
      get old() {
        return old;
      },
      outdate() {
        old = true;
      },
    };
  }

  /** Moves the thing's revision: before a request for it, and before a record of one goes. Never over a failed write. */
  function advance(subject: string, seen: Seen | undefined) {
    const revision = host.newId();
    put(REVISION + subject, revision);
    seen?.moved(subject, revision);
  }
  /** Takes records out. Without `seen`, every form open now is of data from before. */
  function end(subject: string, ids: readonly string[], seen?: Seen) {
    if (ids.length === 0) return;
    advance(subject, seen);
    for (const id of ids) put(recordKey(subject, id), null);
  }

  /** `run` with the thing's lock, never waited for. */
  async function exclusive<T>(subject: string, run: () => Promise<T>): Promise<T> {
    const locks = host.locks();
    if (!locks) throw new AttemptsUnreadableError("locks");
    let ran = false;
    try {
      return await locks.request(LOCK + subject, { ifAvailable: true }, async (lock) => {
        ran = true;
        if (!lock) throw new AttemptBusyError();
        return run();
      });
    } catch (e) {
      if (!ran) throw new AttemptsUnreadableError("locks");
      throw e;
    }
  }

  /**
   * Runs `send` as the only request for what `call` acts on, by `route`. Throws, with nothing sent, when that can't be told
   * (`AttemptsUnreadableError`), another one is being made (`AttemptBusyError`), an earlier one may still run
   * (`AttemptOpenError`) or just turned out to be over (`AttemptEndedError`), and when the form that confirmed it is old
   * (`AttemptStaleError`). `reviewed`: which order or offer was confirmed, for a call that names only its token: another one
   * there isn't the same request. The lock is held until `send` is done, so it ends once the relay or the wallet has answered.
   */
  function inTurn<T>(call: RefusedCall, route: Route, { review, reads, reviewed }: { review: ReviewToken; reads: AttemptReads; reviewed?: string }, send: (turn: Turn) => Promise<T>): Promise<T> {
    const subject = subjectOf(call);
    const { seen } = review;
    return exclusive(subject, async () => {
      if (seen && seen.of(subject) !== revisionOf(subject)) {
        seen.outdate();
        host.outdated?.();
        throw new AttemptStaleError();
      }
      const earlier = openAttempts(subject);
      const current = once(reads.nonce);
      const over = await Promise.all(earlier.map((attempt) => isOver(attempt, reads, current)));
      if (over.includes(true)) {
        end(subject, earlier.filter((_, i) => over[i]).map(({ id }) => id));
        seen?.outdate();
        host.outdated?.();
        throw new AttemptEndedError();
      }
      const operation = operationOf(call.data, reviewed);
      const nonces = new Set(earlier.flatMap(({ route: by, nonce }) => (by === "relay" ? [nonce!] : [])));
      const off = turnsOff(call.data);
      // Over an open one only the relay goes, at the nonce that one signed. Taking a permission away also goes over a wallet's.
      const again = route === "relay" && nonces.size <= 1 && (off || earlier.every((attempt) => attempt.route === "relay" && attempt.call === operation));
      const check = () => stillOpen(subject, reads, seen);
      if (earlier.length > 0 && !again) throw new AttemptOpenError([...new Set(earlier.map((attempt) => attempt.route))], check);
      const [nonce] = nonces;
      // It goes at that one's nonce only while the chain is there: unread, or read by a node behind, nothing tells that it is.
      if (nonce !== undefined && (await current()) !== BigInt(nonce)) throw new AttemptOpenError(["relay"], check);
      return send({
        nonce: nonce === undefined ? undefined : BigInt(nonce),
        earlier: earlier.length > 0,
        open(signed) {
          const attempt: Omit<Attempt, "id"> = { route, call: operation, nonce: signed?.toString(), at: Date.now() };
          const key = host.newId();
          advance(subject, seen);
          put(recordKey(subject, key), JSON.stringify(attempt));
          const add = (more: Partial<Attempt>) => {
            try {
              // Ended meanwhile, it isn't written again.
              if (stored((storage) => storage.getItem(recordKey(subject, key))) === null) return;
              Object.assign(attempt, more);
              put(recordKey(subject, key), JSON.stringify(attempt));
            } catch {
              // The record as it was stays, or is unreadable: either way it holds the next one back.
            }
          };
          return {
            sent(hash) {
              followed.set(hash.toLowerCase(), { subject, id: key, seen, reads });
              add({ hash });
            },
            learnt: (own) => add({ nonce: own.toString() }),
            refused() {
              try {
                end(subject, [key], seen);
              } catch {
                // It stays, and holds the next one back.
              }
            },
          };
        },
      });
    });
  }

  /** Whether an earlier request for `subject` may still run. One found over ends here, and the form's data is old: it is read again. */
  const stillOpen = (subject: string, reads: AttemptReads, seen: Seen | undefined): Promise<boolean> =>
    exclusive(subject, async () => {
      const open = openAttempts(subject);
      const nonce = once(reads.nonce);
      const over = await Promise.all(open.map((attempt) => isOver(attempt, reads, nonce)));
      end(subject, open.filter((_, i) => over[i]).map(({ id }) => id));
      if (over.includes(false)) return true;
      // None is left, whoever ended them.
      seen?.outdate();
      host.outdated?.();
      return false;
    });

  /** The requests this page sent and still follows, by hash. */
  const followed = new Map<string, { subject: string; id: string; seen: Seen | undefined; reads: AttemptReads }>();

  /**
   * Ends the record of `hash`, sent from this page, and any other that ended with it, once the chain shows it over. Its receipt alone doesn't tell of a relayed
   * one: a call that reverted spent no nonce, and may run again. Never throws: a record left is read again by the next request.
   */
  async function settleAttempt(hash: string): Promise<void> {
    const known = followed.get(hash.toLowerCase());
    if (!known) return;
    const { subject, id, seen, reads } = known;
    try {
      await exclusive(subject, async () => {
        const open = openAttempts(subject);
        const nonce = once(reads.nonce);
        const over = await Promise.all(open.map((attempt) => isOver(attempt, reads, nonce)));
        const ended = open.filter((_, i) => over[i]).map((attempt) => attempt.id);
        if (open.some((attempt) => attempt.id === id) && !ended.includes(id)) return;
        // Another tab moved it meanwhile: what this form shows stays old.
        const mine = !seen || seen.of(subject) === revisionOf(subject);
        end(subject, ended, mine ? seen : undefined);
        followed.delete(hash.toLowerCase());
      });
    } catch {
      // Busy, or unreadable.
    }
  }

  function resetForTests() {
    followed.clear();
    for (const key of [...keysOf(RECORD), ...keysOf(REVISION)]) stored((storage) => storage.removeItem(key));
  }

  return { inTurn, settleAttempt, openAttempts, seenNow, resetForTests };
}
export type Attempts = ReturnType<typeof createAttempts>;
