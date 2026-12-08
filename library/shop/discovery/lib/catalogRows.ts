import type { ShopClient } from "../../api/shop";

export async function catalogRowsByIds<T>(client: ShopClient, ids: string[], signal?: AbortSignal): Promise<T[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  const pages = await Promise.all(chunks.map(async chunk => {
    const response = await client.catalog.items<{ data?: T[] }>({ first: chunk.length * 2, id: chunk }, signal ? { signal } : undefined);
    return response.data ?? [];
  }));
  return pages.flat();
}

export function firstRowPerKey<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T> {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!byKey.has(key)) byKey.set(key, row);
  }
  return byKey;
}
