// Read every page of a catalyst /explorer listing ({ elements, totalAmount }). Pure (no SDK
// imports) so react-web's vitest can cover it. A failed page rejects the whole read, so callers
// never cache a partial or empty list as if it were the player's collection.

export type Page<T> = { elements?: T[]; totalAmount?: number }

export async function readAllPages<T>(
  load: (pageNum: number) => Promise<Page<T>>,
  opts: { pageSize: number; maxPages: number }
): Promise<T[]> {
  return (await readPages(load, opts)).rows
}

/**
 * The same read, saying whether it is the whole listing (`complete`): every page had its list and the rows reached the
 * `totalAmount` the server gave. A short page before that total, a page without a list or a total, or the page cap with
 * rows still unread is not: what such a read lacks says nothing about what the player holds.
 */
export async function readPages<T>(
  load: (pageNum: number) => Promise<Page<T>>,
  opts: { pageSize: number; maxPages: number }
): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = []
  for (let pageNum = 1; pageNum <= opts.maxPages; pageNum++) {
    const page = await load(pageNum)
    const elements = Array.isArray(page.elements) ? page.elements : null
    rows.push(...(elements ?? []))
    const total = typeof page.totalAmount === 'number' ? page.totalAmount : null
    if (elements == null) return { rows, complete: false }
    if (total != null && rows.length >= total) return { rows, complete: rows.length === total }
    if (elements.length < opts.pageSize) return { rows, complete: false }
  }
  return { rows, complete: false }
}
