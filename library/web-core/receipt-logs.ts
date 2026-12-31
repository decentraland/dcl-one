// What a mined transaction logged, for who needs to know which tokens it moved. A receipt with a log that can't be read is
// no answer (`readLogs` gives null): it is asked for again, and never taken for a transaction that failed.
import { isAddressEqual, isHash, isHex, zeroAddress, type Hex } from "viem";

/** `address` is lowercase. */
export type TxLog = { address: Hex; topics: Hex[]; data: Hex; logIndex: number };

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const QUANTITY = /^0x[0-9a-f]{1,12}$/i;
/** Transfer(address indexed from, address indexed to, uint256 indexed tokenId) */
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** A node's small number ("0x1f"), or null. */
export const index = (value: unknown): number | null => (typeof value === "string" && QUANTITY.test(value) ? Number(value) : null);

export function readLogs(raw: unknown): TxLog[] | null {
  if (!Array.isArray(raw)) return null;
  const logs: TxLog[] = [];
  for (const log of raw as (Record<string, unknown> | null)[]) {
    const logIndex = index(log?.logIndex);
    if (!log || logIndex === null || typeof log.address !== "string" || !ADDRESS.test(log.address) || !isHex(log.data)) return null;
    if (!Array.isArray(log.topics) || !log.topics.every((topic) => typeof topic === "string" && isHash(topic))) return null;
    logs.push({ address: log.address.toLowerCase() as Hex, topics: log.topics as Hex[], data: log.data, logIndex });
  }
  return logs;
}

export type TokenTransfer = { from: Hex; to: Hex; tokenId: string; logIndex: number };

/** The tokens of `contract` the transaction moved, in order. An amount of a currency is no token: its log has one topic less. */
export function transfers({ logs }: { logs: readonly TxLog[] }, contract: string): TokenTransfer[] {
  const account = (topic: Hex): Hex => `0x${topic.slice(-40).toLowerCase()}`;
  return logs
    .filter(({ address, topics }) => address === contract.toLowerCase() && topics.length === 4 && topics[0]!.toLowerCase() === TRANSFER)
    .map(({ topics, logIndex }) => ({ from: account(topics[1]!), to: account(topics[2]!), tokenId: BigInt(topics[3]!).toString(), logIndex }));
}

/** The tokens of `contract` the transaction made for `to`. */
export const mintedTokens = (receipt: { logs: readonly TxLog[] }, { contract, to }: { contract: string; to: string }): string[] =>
  transfers(receipt, contract)
    .filter((moved) => isAddressEqual(moved.from, zeroAddress) && moved.to === to.toLowerCase())
    .map(({ tokenId }) => tokenId);
