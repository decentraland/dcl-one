/** "1-20" style label for the items visible on `page`, given the page size and how many were returned. */
export function pageRangeLabel(page: number, limit: number, shown: number): string {
  if (shown <= 0) return '0'
  const from = (page - 1) * limit + 1
  const to = from + shown - 1
  return from === to ? String(from) : `${from}-${to}`
}
