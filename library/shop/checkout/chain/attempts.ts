// One request at a time for one thing. A call handed to the relay or to a wallet may still run after its answer is lost, so
// every sender of the Shop goes through `inTurn`: it holds the thing's lock, reads what earlier requests left open, and keeps
// a record of its own before anything goes out. A record goes only once its call can't run any more. The storage and the
// locks are the page's, which its host hands over (`@dcl/one-ui/apps/shop/checkout/chain/attempts`).
import { decodeFunctionData, keccak256, parseAbi, stringToHex } from "viem";

import { COUPON_MANAGER_ABI, COUPON_MANAGERS, LEGACY_BID, LEGACY_MARKETPLACE, MANA_TOKEN, MARKETPLACE_ABI, marketplaceVersion } from "../../market/lib/contracts";
import { CHAIN, type ChainId } from "../../model/chain";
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

const sameExit = (chosen: Exit | undefined, now: Exit): boolean => !!chosen && chosen.call === now.call && chosen.revision === now.revision && chosen.signIn === now.signIn && chosen.open.join() === now.open.join();

/** Whether other calls act on the same thing as `data` does: one of any other kind is only ever sent again as itself. */
export const isShared = (data: `0x${string}`): boolean => callSubject(data) !== data.toLowerCase();

/** Buying an order names the token and its price, and not the order. */
const buysOrder = (data: `0x${string}`): boolean => callSubject(data).startsWith("executeorder:");
const takesOrderDown = (data: `0x${string}`): boolean => callSubject(data).startsWith("cancelorder:");

const CANCEL_BID = parseAbi(["function cancelBid(address _tokenAddress, uint256 _tokenId)"]);

/** Whether `call` takes an older offer down on Polygon. It names the token and not the offer: a newer one of the same bidder's goes too. */
function takesBidDown({ chainId, to, data }: RefusedCall): boolean {
  if (chainId !== CHAIN.POLYGON || to.toLowerCase() !== LEGACY_BID[CHAIN.POLYGON]?.address) return false;
  try {
    decodeFunctionData({ abi: CANCEL_BID, data });
    return true;
  } catch {
    return false;
  }
}

/** Whether `call` buys an order from Polygon's older marketplace, which takes it only at its price and forgets it before anything moves: once bought, a second one is refused. */
const buysOrderOnce = ({ chainId, to, data }: RefusedCall): boolean => buysOrder(data) && chainId === CHAIN.POLYGON && to.toLowerCase() === LEGACY_MARKETPLACE[CHAIN.POLYGON]?.address.toLowerCase();

const ERC721 = 3;

type SignedTrade = { checks: { uses: bigint }; received: readonly { assetType: bigint | number }[] };

/**
 * Whether `call` accepts one offer that its contract takes once: the newest marketplace marks a trade signed for one use as
 * used, and the older offers' contract forgets an offer it took. Only Polygon's, where both were seen to refuse a second one.
 */
function takesOfferOnce({ chainId, to, data }: RefusedCall): boolean {
  if (chainId !== CHAIN.POLYGON) return false;
  try {
    if (marketplaceVersion({ contract: to, chainId }) === "V3") {
      const { functionName, args } = decodeFunctionData({ abi: MARKETPLACE_ABI, data });
      const trades = (functionName === "accept" ? args[0] : []) as readonly SignedTrade[];
      return trades.length === 1 && trades[0]!.checks.uses === 1n && trades[0]!.received.length === 1 && Number(trades[0]!.received[0]!.assetType) === ERC721;
    }
    const { functionName, args } = decodeFunctionData({ abi: SUBJECTS, data });
    return functionName === "safeTransferFrom" && args.length === 4 && args[1].toLowerCase() === LEGACY_BID[CHAIN.POLYGON]?.address && args[3].length === 66;
  } catch {
    return false;
  }
}

/** Whether `call` ends one discount: it names that one, so a second time only costs its fee again. */
function endsDiscount({ chainId, to, data }: RefusedCall): boolean {
  if (!Object.values(COUPON_MANAGERS).some((managers) => managers[chainId as ChainId]?.address === to.toLowerCase())) return false;
  try {
    const { functionName, args } = decodeFunctionData({ abi: COUPON_MANAGER_ABI, data });
    return functionName === "cancelSignature" && args[0].length === 1;
  } catch {
    return false;
  }
}

/**
 * Whether `call` may go once more after its owner read that an earlier one may still run. Only what does no more harm twice
 * than a second fee, or than what its warning says: giving a permission, a transfer, taking a listing, an offer or a
 * discount down, an offer or an order its contract takes once. A call of any other kind never does.
 */
export function mayRepeat(call: RefusedCall, reviewed?: string): boolean {
  const { data } = call;
  if (turnsOff(data)) return false;
  if (buysOrder(data)) return !!reviewed && buysOrderOnce(call);
  if (takesOrderDown(data) || takesBidDown(call)) return !!reviewed;
  if (/^(approve|setapprovalforall):/i.test(callSubject(data)) || callSubject(data) === "setMinters") return true;
  // With data, it hands the token over to an offer.
  if (callSubject(data).startsWith("transfer:")) return decodeFunctionData({ abi: SUBJECTS, data }).args.length === 3 || takesOfferOnce(call);
  if (takesOfferOnce(call) || endsDiscount(call)) return true;
  try {
    return decodeFunctionData({ abi: MARKETPLACE_ABI, data }).functionName === "cancelSignature";
  } catch {
    return false;
  }
}

/** What has to be the same for a call to go again. An allowance may be of another amount: at one nonce only one of them runs. */
const operationOf = (data: `0x${string}`, reviewed = ""): string =>
  callSubject(data).startsWith("approve:") && !turnsOff(data) ? "approve" : reviewed ? `${keccak256(data)}:${reviewed.toLowerCase()}` : keccak256(data);

/** Whether `call` allows an amount of MANA: the last one to run is the one that stays, whatever the amounts. */
const allowsMana = ({ chainId, to, data }: RefusedCall): boolean => operationOf(data) === "approve" && MANA_TOKEN[chainId as ChainId]?.address === to.toLowerCase();

/** The thing `call` acts on, for its account on its contract and network. */
export const subjectOf = (call: RefusedCall): string =>
  keccak256(stringToHex(`${call.chainId}:${call.to.toLowerCase()}:${call.from.toLowerCase()}:${callSubject(call.data)}`)).slice(2);

export type Route = "relay" | "wallet";
/**
 * One request that may still run. `nonce`: the relay's, which its signature names, or the wallet transaction's own once learnt.
 * `exact`: its bytes, where `call` takes some that differ for the same one. `data`: a batch of copies whole, which only its owner's form can write again (`openBatch`). `by` and `block`: the sign-in that asked for it and the newest block by then, to look for a transaction it may have become.
 */
export type Attempt = { id: string; route: Route; call: string; exact?: string; data?: string; nonce?: string; hash?: string; at: number; by?: string; block?: string };

const RECORD = "dcl-shop-attempt:v1:";
const REVISION = "dcl-shop-attempt-revision:v1:";
const LOCK = "dcl-shop-attempt-lock:v1:";
const PROBE = "dcl-shop-attempt-probe:v1:";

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
  constructor(readonly routes: readonly Route[], readonly check?: () => Promise<boolean>, /** The one retry its owner may choose once warned, where there is any. */ readonly exit?: Exit) {
    super("An earlier request for this may still go through, so nothing new was sent. Wait a few minutes before you try again.");
  }
}
/** Nothing was sent: a permission given earlier may still land after it is taken away, and its owner wasn't told. `open`: which. */
export class AttemptGrantOpenError extends AttemptError {
  override name = "AttemptGrantOpenError";
  constructor(readonly open: readonly string[]) {
    super("An earlier request to turn this on may still go through, so nothing was sent. Review it and try again.");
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
  const { route, call, exact, data, nonce, hash, at, by, block } = kept ?? {};
  if ((route !== "relay" && route !== "wallet") || typeof call !== "string" || typeof at !== "number" || !isNonce(nonce) || !isHash(hash) || !isNonce(block) || (by !== undefined && typeof by !== "string") || (exact !== undefined && typeof exact !== "string") || (route === "relay" && nonce === undefined)) throw unreadable();
  return { id, route, call, exact, data: typeof data === "string" ? data : undefined, nonce, hash, at, by, block };
}

/** Each thing's revision at one moment; null when the storage couldn't be read. */
export type Revisions = ReadonlyMap<string, string> | null;

/**
 * What a form knew of every thing's requests when the data it shows was read. A thing whose revision isn't that one any more
 * had another request since, over or not, and what the form shows of it is old. The form's own requests keep it up to date.
 */
export type Seen = {
  /** Undefined while what the form shows of it is old. */
  of(subject: string): string | null | undefined;
  moved(subject: string, revision: string): void;
  /** Whether what the form shows of something is old: a request for it goes on only from data read again. */
  readonly old: boolean;
  outdate(subject: string): void;
  /** Goes on with what was old, once each of `reads`, the revisions as each data on screen began to be read, is of now. */
  refresh(reads: readonly Revisions[]): void;
};

/**
 * One retry its owner chose after reading that `open`, the earlier requests, may still run: of this call, byte for byte, by
 * this sign-in, while its thing's revision is this one. Any other call, or a request more or less, takes a new warning.
 * For the warning's words: `hashes`, the transactions known of those, and `other`, that one of them is for another order, or
 * allows another amount of MANA. `pays`: it was held back on its way to the wallet, which sends it for its network fee.
 * `refused`: the relay was asked for this retry and said that it sent nothing.
 */
export type Exit = { readonly call: string; readonly open: readonly string[]; readonly revision: string | null; readonly signIn?: number; readonly hashes?: readonly string[]; readonly other?: boolean; readonly pays?: boolean; readonly refused?: boolean };

/** How the chain tells that a request is over. A read that fails throws, or answers false: the request stays open. */
export type AttemptReads = {
  /** The contract's meta-transaction nonce for the account. */
  nonce(): Promise<bigint>;
  /** Whether a wallet's transaction has a receipt, or another took its nonce. */
  over(hash: string, nonce: bigint | null): Promise<boolean>;
  /** The newest block, kept with a request as it begins. */
  block?(): Promise<bigint | null>;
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
  /** The retry that paying for this one is, once refused: only for one its owner was warned of, with none the relay may still run. */
  exit?(): Exit | undefined;
  /** Reads again whether an earlier one may still run, and only that (`AttemptOpenError.check`). */
  check?: () => Promise<boolean>;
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

  /** Whether it can be written, asked before anybody signs: what is written is as long as a record. */
  const writable = (subject: string, data = "") => {
    const key = `${PROBE}${subject}`;
    put(key, "0".repeat(512 + data.length));
    put(key, null);
  };

  const revisionOf = (subject: string) => stored((storage) => storage.getItem(REVISION + subject));

  /** `call`'s thing's revision now, as a refusal keeps it (`RefusedCall`). Unread, it is one that no other equals. */
  function revisionNow(call: RefusedCall): string | null {
    try {
      return revisionOf(subjectOf(call));
    } catch {
      return "";
    }
  }

  /** Every thing's revision, taken as a read of the page's data begins. */
  function revisionsNow(): Revisions {
    try {
      return new Map(keysOf(REVISION).map((key) => [key.slice(REVISION.length), stored((storage) => storage.getItem(key)) ?? ""]));
    } catch {
      return null;
    }
  }

  /** What a form knows (`Seen`) that shows data read as of `reads`: with none, it is about to read it. */
  function seenNow(reads: readonly Revisions[] = []): Seen {
    let seen = new Map<string, string | null>();
    /** The things it shows old data of; null when that can't be told of any. */
    let old: Set<string> | null = null;
    /** The things that changed since one of `reads` began. */
    const changed = (now: ReadonlyMap<string, string>, reads: readonly Revisions[]) =>
      new Set(reads.flatMap((read) => [...new Set([...now.keys(), ...read!.keys()])].filter((subject) => read!.get(subject) !== now.get(subject))));
    const refresh = (reads: readonly Revisions[]) => {
      const now = revisionsNow();
      if (!now || reads.includes(null)) return;
      const still = changed(now, reads);
      if (old === null) seen = new Map(now);
      else for (const subject of old) if (!still.has(subject)) seen.set(subject, now.get(subject) ?? null);
      old = old === null ? still : new Set([...old].filter((subject) => still.has(subject)));
    };
    refresh(reads);
    return {
      of(subject) {
        if (old === null) throw unreadable();
        return old.has(subject) ? undefined : (seen.get(subject) ?? null);
      },
      moved(subject, revision) {
        seen.set(subject, revision);
      },
      get old() {
        return old === null || old.size > 0;
      },
      outdate: (subject) => void old?.add(subject),
      refresh,
    };
  }

  /** The sign-in of a review, told apart from the same number on another page. */
  let page: string | undefined;
  const signInOf = ({ signIn }: ReviewToken) => (signIn === undefined ? undefined : `${(page ??= host.newId())}:${signIn}`);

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
   * The earlier requests for `subject` that may still run, read with its lock held. Throws when the form that asks is old
   * (`AttemptStaleError`), and when one of them just turned out to be over (`AttemptEndedError`).
   */
  async function earlierOf(subject: string, reads: AttemptReads, seen: Seen | undefined, nonce: () => Promise<bigint | null>): Promise<Attempt[]> {
    if (!seen || seen.of(subject) !== revisionOf(subject)) {
      seen?.outdate(subject);
      host.outdated?.();
      throw new AttemptStaleError();
    }
    const earlier = openAttempts(subject);
    const over = await Promise.all(earlier.map((attempt) => isOver(attempt, reads, nonce)));
    if (!over.includes(true)) return earlier;
    end(subject, earlier.filter((_, i) => over[i]).map(({ id }) => id));
    seen.outdate(subject);
    host.outdated?.();
    throw new AttemptEndedError();
  }

  /** The nonces that the relay's of `earlier` signed. */
  const noncesOf = (earlier: readonly Attempt[]) => new Set(earlier.flatMap(({ route, nonce }) => (route === "relay" ? [nonce!] : [])));

  /**
   * What a warning is of: `call`, by this sign-in, over `earlier`. Those are of the same one, an order's removal, or allow the
   * same contract another amount of MANA. Undefined when nothing may go beside them.
   */
  function exitOf(call: RefusedCall, route: Route, subject: string, earlier: readonly Attempt[], { signIn }: ReviewToken, reviewed?: string): Exit | undefined {
    const operation = operationOf(call.data, reviewed);
    const exact = keccak256(call.data);
    const nonces = noncesOf(earlier);
    const allows = allowsMana(call);
    // The same bytes also buy another order of the token at that price.
    const same = takesOrderDown(call.data) || earlier.every((attempt) => (attempt.exact === exact && (!buysOrder(call.data) || attempt.call === operation)) || (allows && attempt.call === operation));
    if (nonces.size > 1 || !same || !mayRepeat(call, reviewed)) return undefined;
    return {
      call: keccak256(stringToHex(`${call.chainId}:${call.to}:${call.from}:${call.data}:${reviewed ?? ""}`.toLowerCase())),
      open: earlier.map(({ id }) => id).sort(),
      revision: revisionOf(subject),
      signIn,
      hashes: earlier.flatMap(({ hash }) => hash ?? []),
      other: earlier.some((attempt) => attempt.call !== operation || (allows && attempt.exact !== exact)),
      pays: route === "wallet" && nonces.size === 0,
    };
  }

  /**
   * Runs `send` as the only request for what `call` acts on, by `route`. Throws, with nothing sent, when that can't be told
   * (`AttemptsUnreadableError`), another one is being made (`AttemptBusyError`), an earlier one may still run
   * (`AttemptOpenError`) or just turned out to be over (`AttemptEndedError`), and when the form that confirmed it is old
   * (`AttemptStaleError`) or doesn't say what it knew. `reviewed`: which order or offer was confirmed, for buying one or taking one
   * down, a call that names only its token: another one there isn't the same request, and one it doesn't name never goes again. `told`: the
   * permissions given earlier that its owner knows may still land after this takes it away; another one stops it
   * (`AttemptGrantOpenError`). The lock is held until `send` is done, so it ends once the relay or the wallet has answered.
   */
  function inTurn<T>(call: RefusedCall, route: Route, { review, reads, reviewed, told = [] }: { review: ReviewToken; reads: AttemptReads; reviewed?: string; told?: readonly string[] }, send: (turn: Turn) => Promise<T>): Promise<T> {
    const subject = subjectOf(call);
    const { seen } = review;
    return exclusive(subject, async () => {
      const current = once(reads.nonce);
      const earlier = await earlierOf(subject, reads, seen, current);
      // Read before anything goes out, and never waited for.
      const began = once(async () => (reads.block ? reads.block() : null))();
      const operation = operationOf(call.data, reviewed);
      const exact = keccak256(call.data);
      const nonces = noncesOf(earlier);
      const off = turnsOff(call.data);
      const grants = off ? earlier.filter((attempt) => attempt.call !== operation).map(({ id }) => id) : [];
      if (route === "relay" && grants.some((id) => !told.includes(id))) {
        host.outdated?.();
        throw new AttemptGrantOpenError(grants);
      }
      // Over an open one only the relay goes, at the nonce that one signed. Taking a permission away also goes over a wallet's.
      const again = route === "relay" && nonces.size <= 1 && (off || (earlier.every((attempt) => attempt.route === "relay" && attempt.call === operation) && (takesOrderDown(call.data) ? !!reviewed : !buysOrder(call.data))));
      const check = () => stillOpen(subject, reads, seen);
      const exitNow = () => exitOf(call, route, subject, earlier, review, reviewed);
      const exit = again ? undefined : exitNow();
      // The relay's pins the nonce, so that at most one of the two runs: none is paid for beside it. What it signed for never
      // expires, so an order, which its marketplace sells once, may be, after the relay said that it sent nothing of the retry.
      const soldOnce = buysOrderOnce(call);
      const warned = !!exit && sameExit(review.exit, exit) && (route === "relay" || nonces.size === 0 || (soldOnce && !!review.exit?.refused));
      if (earlier.length > 0 && !again && !warned) throw new AttemptOpenError([...new Set(earlier.map((attempt) => attempt.route))], check, exit);
      const [nonce] = nonces;
      // It goes at that one's nonce only while the chain is there: unread, or read by a node behind, nothing tells that it is.
      if (nonce !== undefined && (await current()) !== BigInt(nonce)) throw new AttemptOpenError(["relay"], check);
      const batch = callSubject(call.data) === "issueTokens" ? call.data : undefined;
      writable(subject, batch);
      // The warning was read for one retry, however this one ends.
      if (warned) advance(subject, seen);
      return send({
        check,
        nonce: nonce === undefined ? undefined : BigInt(nonce),
        earlier: earlier.length > 0,
        exit() {
          const next = warned && (nonces.size === 0 || soldOnce) ? exitNow() : undefined;
          return next && route === "relay" ? { ...next, refused: true } : next;
        },
        open(signed) {
          const attempt: Omit<Attempt, "id"> = { route, call: operation, exact, data: batch, nonce: signed?.toString(), at: Date.now(), by: signInOf(review) };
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
          void began?.then((block) => block !== null && add({ block: block.toString() }));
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
      if (!seen) return false;
      seen.outdate(subject);
      host.outdated?.();
      return false;
    });

  /**
   * Runs `send`, a request that only serves `call`, while no other one for what `call` acts on may run or is being made: an
   * earlier one would use what `send` gives. Throws as `inTurn` does, with nothing sent, and holds the same lock until `send`
   * is done. `call` itself takes its own turn afterwards. Beside an earlier one it runs only for the retry of `call` that its
   * owner chose (`review.exit`), which it leaves for `call` to use.
   */
  function whileFree<T>(call: RefusedCall, reads: AttemptReads, review: ReviewToken, send: () => Promise<T>, reviewed?: string): Promise<T> {
    const subject = subjectOf(call);
    const { seen } = review;
    return exclusive(subject, async () => {
      const earlier = await earlierOf(subject, reads, seen, once(reads.nonce));
      const exit = earlier.length > 0 ? exitOf(call, "relay", subject, earlier, review, reviewed) : undefined;
      if (earlier.length > 0 && !(exit && sameExit(review.exit, exit))) throw new AttemptOpenError([...new Set(earlier.map(({ route }) => route))], () => stillOpen(subject, reads, seen), exit);
      return send();
    });
  }

  /** The permissions given for what `call` takes away that may still land, over or not by now. */
  const openGrants = (call: RefusedCall): string[] =>
    openAttempts(subjectOf(call))
      .filter((attempt) => attempt.call !== operationOf(call.data))
      .map(({ id }) => id);

  /** The batch of copies of `call`'s collection that may still run, as it was sent: null with none, or with one kept without it or that can't be read. */
  function openBatch(call: RefusedCall): `0x${string}` | null {
    try {
      const [first, ...others] = openAttempts(subjectOf(call));
      const data = first?.data as `0x${string}` | undefined;
      return data && keccak256(data) === first!.exact && others.every(({ exact }) => exact === first!.exact) ? data : null;
    } catch {
      return null;
    }
  }

  /** `AttemptOpenError.check` for `call`, outside any request for it: its caller reads again what it shows. */
  const checkOpen = (call: RefusedCall, reads: AttemptReads): Promise<boolean> => stillOpen(subjectOf(call), reads, undefined);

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

  return { inTurn, whileFree, settleAttempt, openAttempts, openGrants, openBatch, checkOpen, revisionNow, revisionsNow, seenNow, resetForTests };
}
export type Attempts = ReturnType<typeof createAttempts>;
