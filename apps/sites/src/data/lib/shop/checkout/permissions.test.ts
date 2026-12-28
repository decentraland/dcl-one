// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { encodeAbiParameters } from "viem";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { forgetSentPermission, inTurn, keepSentPermission, permissionSendEnded, sentPermission } from "./permissionSends";
import { itemPermissions, permissionQuery, permissionSentQuery, readPermissionNow } from "./permissions";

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

it("asks about LAND, Estates and NAMEs though the account holds none now, each once", () => {
  const { land, estate, nameRegistrar } = LAND_NETWORKS[1]!;
  const contracts = (held: { contract: string; chainId: number }[]) => itemPermissions(1, held).filter(({ use }) => use === "sell").map(({ contractAddress }) => contractAddress);
  expect(contracts([])).toEqual([land, estate, nameRegistrar].map((contract) => contract.toLowerCase()));
  expect(contracts([{ contract: estate, chainId: 1 }]).sort()).toEqual(contracts([]).sort());
});

it("reads the permission now whatever the page's own read answers later", async () => {
  const permission = permissions[0]!;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let answer: ((state: string) => void) | null = null;
  const slow = { call: () => new Promise((done) => (answer = done)) } as unknown as ShopServices["reader"];
  const query = permissionQuery(permission, TWO!, slow);
  const read = client.fetchQuery(query).catch(() => undefined);
  await vi.waitFor(() => expect(answer).not.toBeNull());
  expect(await readPermissionNow(client, permission, TWO!, { call: async () => off } as unknown as ShopServices["reader"])).toEqual({ on: false, amount: null });
  answer!(on!);
  await read;
  expect(client.getQueryData(query.queryKey)).toEqual({ on: false, amount: null });
});

it("reads it as of the block given or the node's newest, never an older one", async () => {
  const asked: bigint[] = [];
  const at = (newest: bigint) => ({ blockNumber: async () => newest, callAt: async (_chain: number, _to: string, _data: string, block: bigint) => (asked.push(block), off) }) as unknown as ShopServices["reader"];
  for (const newest of [4n, 9n]) await readPermissionNow(new QueryClient(), permissions[0]!, TWO!, at(newest), 5n);
  expect(asked).toEqual([5n, 9n]);
});

const MINUTE = 60_000;
const quiet = { receipt: async () => null, blockNumber: async () => 3n } as unknown as NonNullable<ShopServices["reader"]>;
const ended = (sent: Parameters<typeof permissionSendEnded>[2], reader: object) => permissionSendEnded(TWO!, "one", sent, 137, { ...quiet, ...reader } as ShopServices["reader"], new AbortController().signal);

it.each([
  ["just sent", 0, null],
  ["sent 29 minutes ago", 29, null],
  ["sent 31 minutes ago", 31, { block: null }],
])("takes one the chain doesn't know as lost only after 30 minutes: %s", async (_, minutes, expected) => {
  expect(await ended({ hash: FIRST!, at: Date.now() - minutes * MINUTE }, { transactionSender: async () => null })).toEqual(expected);
});

it("never takes one the chain still knows as lost, however long it has waited", async () => {
  const known = { transactionSender: async () => ({ from: ONE, nonce: 7n, chainId: 137 }), minedTransactionCount: async () => 7n };
  expect(await ended({ hash: FIRST!, at: Date.now() - 600 * MINUTE }, known)).toBeNull();
});

it("remembers who sent it, for the chain forgets one that another took the place of, and says where it saw that", async () => {
  keepSentPermission(TWO!, "one", FIRST!);
  expect(await ended(sentPermission(TWO!, "one")!, { transactionSender: async () => ({ from: ONE, nonce: 7n, chainId: 137 }), minedTransactionCount: async () => 7n })).toBeNull();
  const sent = sentPermission(TWO!, "one")!;
  expect(sent).toMatchObject({ hash: FIRST, by: { from: ONE, nonce: "7" } });
  expect(await ended(sent, { transactionSender: async () => null, minedTransactionCount: async (_chain: number, from: string) => (from === ONE ? 8n : 0n) })).toEqual({ block: 3n });
});

it("doesn't remember who sent one over another sent since", async () => {
  const later = `0x${"cd".repeat(32)}`;
  keepSentPermission(TWO!, "one", FIRST!);
  await ended(sentPermission(TWO!, "one")!, { transactionSender: async () => (keepSentPermission(TWO!, "one", later), { from: ONE, nonce: 7n, chainId: 137 }), minedTransactionCount: async () => 7n });
  expect(sentPermission(TWO!, "one")).toEqual({ hash: later, at: expect.any(Number) });
});

it("keeps what the browser won't store for as long as the page is open", () => {
  const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  onTestFinished(() => blocked.mockRestore());
  keepSentPermission(TWO!, "two", FIRST!);
  expect(localStorage).toHaveLength(0);
  expect(sentPermission(TWO!, "two")?.hash).toBe(FIRST);
  forgetSentPermission(TWO!, "two", FIRST!);
  expect(sentPermission(TWO!, "two")).toBeNull();
});

it("runs once, at once, when the browser refuses the lock, and tells a failure of its own", async () => {
  const refused = { request: () => Promise.reject(new DOMException("denied", "SecurityError")) } as unknown as LockManager;
  const run = vi.fn(async (_waited: boolean) => undefined);
  await inTurn(refused, "one", run);
  expect(run.mock.calls).toEqual([[false]]);
  const free = { request: (_name: string, _options: unknown, granted: (lock: object) => Promise<unknown>) => granted({}) } as unknown as LockManager;
  const fails = vi.fn(() => Promise.reject(new Error("its own")));
  await expect(inTurn(free, "one", fails)).rejects.toThrow("its own");
  expect(fails).toHaveBeenCalledTimes(1);
});
