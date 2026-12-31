import { afterEach, beforeEach } from "vitest";
import { parseAbi } from "viem";
import { LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI } from "@shop/market/lib/contracts";

export const signedMarket = [...MARKETPLACE_ABI, ...parseAbi(["function cancelledSignatures(bytes32) view returns (bool)"])] as const;
export const emptyOrder = [`0x${"00".repeat(32)}`, `0x${"00".repeat(20)}`, `0x${"00".repeat(20)}`, 0n, 0n];
export const earlierPolygon = "0x02080031b45a3c67d338dd4a2cc309d28756a160";
export const emptyBooks = Object.fromEntries([...Object.values(LEGACY_MARKETPLACE).flatMap((book) => book ? [book.address] : []), earlierPolygon]
  .map((address) => [address, { abi: LEGACY_MARKETPLACE_ABI, answer: () => emptyOrder }]));

const initialLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
beforeEach(() => {
  const held = new Set<string>();
  const request = async (name: string, _: LockOptions, run: (lock: object | null) => Promise<unknown>) => {
    if (held.has(name)) return run(null);
    held.add(name);
    try {
      return await run({ name });
    } finally {
      held.delete(name);
    }
  };
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
});

afterEach(() => {
  if (initialLocks) Object.defineProperty(navigator, "locks", initialLocks);
  else Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
});
