// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { encodeAbiParameters } from "viem";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import { forgetSentPermission, keepSentPermission, sentPermission } from "./permissionSends";
import { itemPermissions, permissionQuery, permissionSentQuery } from "./permissions";

const collections = Array.from({ length: 4 }, (_, i) => ({ contract: `0x${String(i + 1).repeat(40)}`, chainId: 137 }));
const [ONE, TWO] = [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`];
const permissions = itemPermissions(1, collections).filter(({ chainId }) => chainId === 137);
const [on, off] = [true, false].map((approved) => encodeAbiParameters([{ type: "bool" }], [approved]));

/** The first account's reads never answer, whatever they are told; the second's do. */
const reader = { call: (_chain: number, _to: string, data: string) => (data.includes("a".repeat(40)) ? new Promise(() => {}) : Promise.resolve(on)) } as unknown as ShopServices["reader"];

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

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

const [FIRST, SECOND] = [`0x${"1".repeat(64)}`, `0x${"2".repeat(64)}`];

it("keeps the transaction it sent while the chain can't say how it ended", async () => {
  const permission = permissions[0]!;
  keepSentPermission(TWO!, permission.id, FIRST!);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const down = { ...reader, receipt: () => Promise.reject(new Error("down")) } as unknown as ShopServices["reader"];
  // On, as the page has read before it asks.
  await client.fetchQuery(permissionQuery(permission, TWO!, down));
  expect(await client.fetchQuery(permissionSentQuery(permission, TWO!, down))).toBe(FIRST);
  expect(sentPermission(TWO!, permission.id)?.hash).toBe(FIRST);
});

it("answers with the later one another tab sent while the permission was read after the first one ended", async () => {
  const permission = permissions[0]!;
  keepSentPermission(TWO!, permission.id, FIRST!);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let ended = false;
  const chain = {
    receipt: async (_chain: number, hash: string) => (hash === FIRST ? ((ended = true), { status: "reverted" }) : null),
    call: async () => {
      if (ended) keepSentPermission(TWO!, permission.id, SECOND!);
      return on;
    },
  } as unknown as ShopServices["reader"];
  // On and on the page, so it is read again once the first one ended.
  const page = new QueryObserver(client, permissionQuery(permission, TWO!, chain)).subscribe(() => undefined);
  await vi.waitFor(() => expect(client.getQueryData(permissionQuery(permission, TWO!, chain).queryKey)?.on).toBe(true));
  expect(await client.fetchQuery(permissionSentQuery(permission, TWO!, chain))).toBe(SECOND);
  expect(sentPermission(TWO!, permission.id)?.hash).toBe(SECOND);
  page();
});

it("keeps one sent while a read that found the permission off was on its way", async () => {
  const permission = permissions[0]!;
  keepSentPermission(TWO!, permission.id, FIRST!);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const chain = { call: async () => (keepSentPermission(TWO!, permission.id, SECOND!), off) } as unknown as ShopServices["reader"];
  expect(await client.fetchQuery(permissionQuery(permission, TWO!, chain))).toEqual({ on: false, amount: null });
  expect(sentPermission(TWO!, permission.id)?.hash).toBe(SECOND);
  // The one kept before a read is let go by it.
  await client.fetchQuery(permissionQuery(permission, TWO!, { call: async () => off } as unknown as ShopServices["reader"]));
  expect(sentPermission(TWO!, permission.id)).toBeNull();
});

it("keeps the one that ended until the permission is read after it, when the connection goes first", async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  const permission = permissions[0]!;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const chain = {
    receipt: async () => (onlineManager.setOnline(false), { status: "reverted" }),
    call: () => (onlineManager.isOnline() ? Promise.resolve(on) : Promise.reject(new Error("Failed to fetch"))),
  } as unknown as ShopServices["reader"];
  const page = new QueryObserver(client, permissionQuery(permission, TWO!, chain)).subscribe(() => undefined);
  await vi.waitFor(() => expect(client.getQueryData(permissionQuery(permission, TWO!, chain).queryKey)?.on).toBe(true));
  keepSentPermission(TWO!, permission.id, FIRST!);
  expect(await client.fetchQuery(permissionSentQuery(permission, TWO!, chain))).toBe(FIRST);
  expect(sentPermission(TWO!, permission.id)?.hash).toBe(FIRST);
  page();
});

it("forgets one transaction, never a later one", () => {
  const { id } = permissions[0]!;
  keepSentPermission(TWO!, id, SECOND!);
  forgetSentPermission(TWO!, id, FIRST);
  expect(sentPermission(TWO!, id)?.hash).toBe(SECOND);
  forgetSentPermission(TWO!, id, SECOND);
  expect(sentPermission(TWO!, id)).toBeNull();
});
