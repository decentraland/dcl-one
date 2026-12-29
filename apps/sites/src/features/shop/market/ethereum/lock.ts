// One send at a time per account across this site's tabs: the Web Locks API holds the account's lock around reading the
// records, choosing the nonce, signing, writing the record and broadcasting, so two tabs (or the item page and Wallets)
// never sign two transactions for one purchase, nor two at one nonce. A browser without Web Locks sends nothing.

/** Runs `run` holding `account`'s send lock, released when it settles. */
export type SendLock = <T>(account: string, run: () => Promise<T>) => Promise<T>;

export class SendLockUnavailableError extends Error {
  override name = "SendLockUnavailableError";
  constructor() {
    super("This browser can't make sure a purchase is sent once, so nothing was sent.");
  }
}

export const webSendLock: SendLock = (account, run) => {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks?.request) return Promise.reject(new SendLockUnavailableError());
  return locks.request(`dcl:shop:eth-send:${account.toLowerCase()}`, { mode: "exclusive" }, run) as Promise<Awaited<ReturnType<typeof run>>>;
};

/** Another purchase or offer of the account is being sent, maybe in another tab. Nothing was sent. */
export class TurnTakenError extends Error {
  override name = "TurnTakenError";
  constructor() {
    super("Another purchase or offer of yours is still being sent, maybe in another tab, so nothing was sent here.");
  }
}

/** Runs `run` as the only purchase or offer of `account` on `chainId`, or refuses when another one is. */
export type Turn = <T>(account: string, chainId: number, run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

/**
 * One purchase or offer at a time per account and chain across this site's tabs, from its first step to its last: they share
 * the account's MANA and what the marketplaces may take of it. One that finds another is refused, never left waiting, so two
 * can't block each other. The send lock is another one, taken inside this for a moment. What holds the rule is the records
 * (`nonceFor`): this one goes away with its tab, and lets go when `signal` aborts (its dialog closed), though what was sent
 * goes on.
 */
export const oneAtATime: Turn = async (account, chainId, run, signal) => {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks?.request) throw new SendLockUnavailableError();
  signal?.throwIfAborted();
  return (await locks.request(`dcl:shop:eth-turn:${chainId}:${account.toLowerCase()}`, { mode: "exclusive", ifAvailable: true }, (lock) => {
    if (!lock) throw new TurnTakenError();
    // The lock is granted later than it is asked for: a dialog closed meanwhile fires no event any more.
    signal?.throwIfAborted();
    if (!signal) return run();
    const closed = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return Promise.race([run(), closed]);
  })) as Awaited<ReturnType<typeof run>>;
};
