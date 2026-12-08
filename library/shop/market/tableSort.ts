// from: shop@053885fd:app/src/lib/tableSort.ts
// Column sorting for the store dashboard's tables.

export type SortDir = "asc" | "desc";

export type ColumnSort<K extends string> = { key: K; dir: SortDir };

type SortValue = string | number | bigint | null | undefined;

export function nextSort<K extends string>(current: ColumnSort<K> | null, key: K, firstDir: SortDir): ColumnSort<K> {
  if (current?.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  return { key, dir: firstDir };
}

export function sortRows<T>(rows: readonly T[], value: (row: T) => SortValue, dir: SortDir): T[] {
  const sign = dir === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, v: value(row) }))
    .sort((a, b) => {
      const missingA = a.v == null;
      const missingB = b.v == null;
      if (missingA || missingB) return missingA === missingB ? a.index - b.index : missingA ? 1 : -1;
      return sign * compare(a.v as NonNullable<SortValue>, b.v as NonNullable<SortValue>) || a.index - b.index;
    })
    .map((entry) => entry.row);
}

function compare(a: string | number | bigint, b: string | number | bigint): number {
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b, undefined, { sensitivity: "base" });
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
