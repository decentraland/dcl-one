// The rows of a list route past its first page. The routes answer at most 100 rows a request, whatever `first` asks
// (`READER_MAX_FIRST`, services/catalyst/shop/src/market/readers.rs), so a longer read is made of pages.

const PAGE_SIZE = 100;

/**
 * The first `cap` rows of a list, and whether there are more than the ones read. One page at a time: the server answers
 * few sales reads at once, for everyone, and refuses the next one instead of making it wait.
 */
export async function readPages<T>(read: (page: { first: number; skip: number }) => Promise<{ data: T[]; total: number }>, cap: number): Promise<{ rows: T[]; total: number; truncated: boolean }> {
  const rows: T[] = [];
  for (;;) {
    const { data, total } = await read({ first: Math.min(PAGE_SIZE, cap - rows.length), skip: rows.length });
    rows.push(...data);
    if (data.length === 0 || rows.length >= Math.min(total, cap)) return { rows, total, truncated: total > rows.length };
  }
}
