// The rows of a list route past its first page. The routes answer at most 100 rows a request, whatever `first` asks
// (`READER_MAX_FIRST`, services/catalyst/shop/src/market/readers.rs), so a longer read is made of pages.

import { isShopApiError } from "./client";

const PAGE_SIZE = 100;
/** What a page the server was too busy for waits before each new try. */
const RETRY_MS = [500, 1500];

type Page<T> = { data: T[]; total: number };

/** `signal` ends the read once aborted. `sleep` is the host's wait: with none, a refused page fails the read. */
export type PagesOptions = { signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> };

/**
 * The first `cap` rows of a list, and whether there are more than the ones read. One page at a time: the server answers
 * few sales reads at once, for everyone, and refuses one (503) that found no place within a short wait. A page refused
 * so is asked for again, so one doesn't lose the pages already read. A row that left the list between two pages moved a later
 * one onto a page already read: the list is read again then, once.
 */
export async function readPages<T>(
  read: (page: { first: number; skip: number }) => Promise<Page<T>>,
  cap: number,
  { signal, sleep }: PagesOptions = {},
): Promise<{ rows: T[]; total: number; truncated: boolean }> {
  const patiently = async (page: { first: number; skip: number }): Promise<Page<T>> => {
    for (let tries = 0; ; tries++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        return await read(page);
      } catch (e) {
        const wait = RETRY_MS[tries];
        if (!sleep || wait === undefined || signal?.aborted || !isShopApiError(e) || e.status !== 503) throw e;
        await sleep(wait, signal);
      }
    }
  };
  let rows: T[] = [];
  let counted = 0;
  let again = false;
  for (;;) {
    const { data, total } = await patiently({ first: Math.min(PAGE_SIZE, cap - rows.length), skip: rows.length });
    if (total < counted && !again) {
      again = true;
      counted = 0;
      rows = [];
      continue;
    }
    counted = total;
    rows.push(...data);
    if (data.length === 0 || rows.length >= Math.min(total, cap)) return { rows, total, truncated: total > rows.length };
  }
}
