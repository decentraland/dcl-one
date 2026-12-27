import { QueryClient } from "@tanstack/react-query";
import { encodeAbiParameters } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import { itemPermissions, permissionQuery } from "./permissions";

const collections = Array.from({ length: 4 }, (_, i) => ({ contract: `0x${String(i + 1).repeat(40)}`, chainId: 137 }));
const [ONE, TWO] = [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`];
const permissions = itemPermissions(1, collections).filter(({ chainId }) => chainId === 137);
const on = encodeAbiParameters([{ type: "bool" }], [true]);

/** The first account's reads never answer, whatever they are told; the second's do. */
const reader = { call: (_chain: number, _to: string, data: string) => (data.includes("a".repeat(40)) ? new Promise(() => {}) : Promise.resolve(on)) } as unknown as ShopServices["reader"];

afterEach(() => void vi.useRealTimers());

it.each([
  ["the page moved to another account", async (client: QueryClient) => client.cancelQueries()],
  ["they took too long", async () => void (await vi.advanceTimersByTimeAsync(60_000))],
])("lets the next account's permissions be read when an account's reads stall and %s", async (_, end) => {
  vi.useFakeTimers();
  expect(permissions.length).toBeGreaterThan(10);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const permission of permissions) client.fetchQuery(permissionQuery(permission, ONE!, reader)).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  await end(client);
  let read: unknown;
  void client.fetchQuery(permissionQuery(permissions[0]!, TWO!, reader)).then((state) => (read = state));
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toEqual({ on: true, amount: null });
});
