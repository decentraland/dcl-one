
import { shopClient } from "@play/shop/api";
import type { Opts } from "@shop/discovery/api";
import { shopFlags } from "@dcl/one-ui/apps/shop/flags";

export function shopReads(signal?: AbortSignal): Opts {
  return { client: shopClient(), creatorSales: () => shopFlags().creatorSales, signal };
}
