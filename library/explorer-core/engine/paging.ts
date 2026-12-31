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
 * The same read, saying whether it is the whole listing (`complete`): every page had its list and the same total, and the
 * rows reached that total, as distinct rows when `key` names them. A short page before the total, a page without a list
 * or a total, a total that changes between pages, a row repeated, or the page cap with rows still unread is not: what
 * such a read lacks says nothing about what the player holds. The rows are the ones readAllPages answers.
 */
export async function readPages<T>(
  load: (pageNum: number) => Promise<Page<T>>,
  opts: { pageSize: number; maxPages: number; key?: (row: T) => string }
): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = []
  let first: number | null = null
  let consistent = true
  for (let pageNum = 1; pageNum <= opts.maxPages; pageNum++) {
    const page = await load(pageNum)
    const elements = Array.isArray(page.elements) ? page.elements : null
    rows.push(...(elements ?? []))
    const total = typeof page.totalAmount === 'number' && Number.isSafeInteger(page.totalAmount) && page.totalAmount >= 0 ? page.totalAmount : null
    if (elements == null || total == null) return { rows, complete: false }
    first ??= total
    if (total !== first) consistent = false
    if (rows.length >= total) {
      const distinct = opts.key ? new Set(rows.map(opts.key)).size : rows.length
      return { rows, complete: consistent && rows.length === total && distinct === total }
    }
    if (elements.length < opts.pageSize) return { rows, complete: false }
  }
  return { rows, complete: false }
}
