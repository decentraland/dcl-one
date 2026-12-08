import { createShopClient } from "@shop/api/shop";
import type { ShopApi } from "@shop/api/client";
import { shopFlags } from "@dcl/one-ui/apps/shop/flags";
import type { Opts } from "@shop/discovery/api";

import { sitesShopClient } from "../auth/shop-client";

export function shopReads(signal?: AbortSignal): Opts {
  return { client: sitesShopClient(), creatorSales: () => shopFlags().creatorSales, signal };
}

/** shopReads for reads sent before the page's flags are known: each request leaves at once, and its answer maps once `flags` settles. */
export function shopReadsAfter(flags: Promise<unknown>): (signal: AbortSignal) => Opts {
  const api = sitesShopClient().api;
  const settled = flags.catch(() => {});
  const client = createShopClient({ ...api, request: async <T>(...args: Parameters<ShopApi["request"]>) => (await Promise.all([api.request<T>(...args), settled]))[0] });
  return (signal) => ({ ...shopReads(signal), client });
}
