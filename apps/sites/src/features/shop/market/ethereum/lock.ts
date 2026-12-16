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
