// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const chain = vi.hoisted(() => ({ own: vi.fn(), headBlock: vi.fn(async () => 7n) }));
vi.mock("../../market/ethereum/chain", () => ({ headBlock: chain.headBlock }));
vi.mock("../../market/ethereum/venue", () => ({ recordIsWith: chain.own }));

const { useNameRecord } = await import("./useNameRecord");

const NAME = { chainId: 1, contractAddress: `0x${"0E".repeat(20)}`, tokenId: "9" };
const ACCOUNT = `0x${"a1".repeat(20)}`;
let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const read = (name: typeof NAME | null = NAME) => renderHook(() => useNameRecord(name, ACCOUNT), { wrapper }).result;

beforeEach(() => {
  client = new QueryClient();
  chain.own.mockReset();
});

it.each([
  ["the account's", true, "taken"],
  ["somebody else's", false, "open"],
  ["not known", null, "unread"],
])("should say when it is %s", async (_whose, own, record) => {
  chain.own.mockResolvedValue(own);
  const now = read();
  expect(now.current.record).toBe("reading");
  await waitFor(() => expect(now.current.record).toBe(record));
});

it("should say nothing of what an earlier page read until it reads again", async () => {
  chain.own.mockResolvedValue(true);
  const earlier = renderHook(() => useNameRecord(NAME, ACCOUNT), { wrapper });
  await waitFor(() => expect(earlier.result.current.record).toBe("taken"));
  earlier.unmount();
  chain.own.mockResolvedValue(false);
  const seen: string[] = [];
  const now = renderHook(() => (seen.push(useNameRecord(NAME, ACCOUNT).record), seen.at(-1)), { wrapper }).result;
  await waitFor(() => expect(now.current).toBe("open"));
  expect(seen).not.toContain("taken");
});

it("should read nothing with no NAME of the account's", () => {
  expect(read(null).current.record).toBe("reading");
  expect(chain.own).not.toHaveBeenCalled();
});

it("should tell everyone who shows it once it was taken over, over a read still on its way", async () => {
  chain.own.mockResolvedValue(false);
  const page = read();
  await waitFor(() => expect(page.current.record).toBe("open"));
  let late: (own: boolean) => void = () => {};
  chain.own.mockReturnValue(new Promise((done) => (late = done)));
  const dialog = read();
  await waitFor(() => expect(dialog.current.checking).toBe(true));
  act(() => dialog.current.took());
  await waitFor(() => expect(dialog.current.record).toBe("taken"));
  await act(async () => {
    late(false);
    await new Promise((done) => setTimeout(done, 20));
  });
  expect([page.current.record, dialog.current.record]).toEqual(["taken", "taken"]);
});
