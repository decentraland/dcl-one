// The rows of a list route past its first page. The routes answer at most 100 rows a request, whatever `first` asks
// (`READER_MAX_FIRST`, services/catalyst/shop/src/market/readers.rs), so a longer read is made of pages.

const PAGE_SIZE = 100;
/** Pages asked for at once after the first, which says how many there are. */
const AT_ONCE = 4;

/** The first `cap` rows of a list, and whether there are more than the ones read. */
export async function readPages<T>(read: (page: { first: number; skip: number }) => Promise<{ data: T[]; total: number }>, cap: number): Promise<{ rows: T[]; total: number; truncated: boolean }> {
  const pageAt = (skip: number) => ({ first: Math.min(PAGE_SIZE, cap - skip), skip });
  const { data, total } = await read(pageAt(0));
  const rows = [...data];
  const end = Math.min(total, cap);
  for (let skip = PAGE_SIZE; skip < end && rows.length >= skip; skip += PAGE_SIZE * AT_ONCE) {
    const starts = Array.from({ length: AT_ONCE }, (_, i) => skip + i * PAGE_SIZE).filter((start) => start < end);
    const pages = await Promise.all(starts.map((start) => read(pageAt(start))));
    rows.push(...pages.flatMap((page) => page.data));
  }
  return { rows, total, truncated: total > rows.length };
}
