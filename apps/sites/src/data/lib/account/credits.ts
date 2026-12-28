import { createShopApi, type ShopApiMode } from "@shop/api/client";
import type { Endpoint } from "@shop/api/endpoints";
import { shopApiMode } from "@web-core/auth/shopRequest";

/**
 * The path the node serves `endpoint` at: under `/shop-api`, or its legacy alias in legacy mode. The Shop API's endpoint
 * table owns that mapping; only the path is taken from it, and the caller signs the request.
 */
export function shopEndpointPath(endpoint: Endpoint, params: Record<string, string>, mode: ShopApiMode = shopApiMode()): string {
  const paths = createShopApi({
    base: "",
    mode,
    transport: () => Promise.reject(new Error("Shop API paths are resolved, not requested, here")),
  });
  return paths.path(endpoint, params);
}
