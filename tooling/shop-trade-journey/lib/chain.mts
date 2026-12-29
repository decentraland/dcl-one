// What a transaction did on the run's testnet, from its receipt: the tokens it minted, and a sale's token and MANA.
import { erc20Abi, erc721Abi, parseEventLogs, zeroAddress, type Hex, type Log, type TransactionReceipt } from "viem";
import { tokenWords } from "./asked.mts";
import type { ChainClient } from "./funding.mts";
import { placeOf, SEPOLIA } from "./places.mts";
import type { Token } from "./shop.mts";

export type Minted = Token & { itemId: string; hash: Hex; block: bigint };
export type Sale = { hash: Hex; paid: bigint; received: bigint };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** A collection's token id carries its item's in the bits above the issued number. */
const itemOf = (tokenId: bigint) => String(tokenId >> 216n);
/** Whether it is a LAND, an Estate or a NAME, which are copies of no item. */
const isUnique = (t: Token) => SEPOLIA.collections.some((c) => same(c, t.contract));
/** A token as a report calls it. */
export const named = (t: Token): string => (isUnique(t) ? tokenWords(t.contract, t.tokenId) : `token ${issued(t)}`);
/** The number the Shop shows a token by, in place of its whole id. */
export const issued = (t: Token) => `#${BigInt(t.tokenId) & ((1n << 216n) - 1n)} of item ${itemOf(BigInt(t.tokenId))}`;

export async function succeeded(chain: ChainClient, hashes: Hex[]): Promise<TransactionReceipt[]> {
  const receipts = await Promise.all(hashes.map((hash) => chain.getTransactionReceipt({ hash }).catch(() => null)));
  return receipts.filter((r) => r?.status === "success") as TransactionReceipt[];
}

const minted = (logs: Log[], collection: string, to: string): Minted[] =>
  parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: logs.filter((l) => same(l.address, collection)) as Log<bigint, number, false>[] })
    .filter((l) => l.args.from === zeroAddress && same(l.args.to, to))
    .map((l) => ({ contract: collection.toLowerCase(), tokenId: String(l.args.tokenId), itemId: itemOf(l.args.tokenId), hash: l.transactionHash, block: l.blockNumber }));
export const mintsIn = (receipts: TransactionReceipt[], collection: string, to: string): Minted[] => minted(receipts.flatMap((r) => r.logs), collection, to);
/** All that `to` got after `block`, whoever sent it. */
export const mintsAfter = async (chain: ChainClient, collection: string, to: Hex, block: bigint): Promise<Minted[]> =>
  minted(await chain.getContractEvents({ address: collection as Hex, abi: erc721Abi, eventName: "Transfer", args: { from: zeroAddress, to }, fromBlock: block + 1n }), collection, to);

/** The sale of `token` among `receipts`: all the MANA the buyer paid in it, and what the seller got. The token goes from one to
 * the other and nowhere else, or by way of `via`, a contract that takes it first. */
export function saleIn(receipts: TransactionReceipt[], token: Token, seller: string, buyer: string, mana: Hex, via?: string): Sale | undefined {
  for (const receipt of receipts) {
    const moved = parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: receipt.logs.filter((l) => same(l.address, token.contract)) });
    const went = moved.filter((l) => String(l.args.tokenId) === token.tokenId);
    const stops = [seller, ...(via ? [via] : []), buyer];
    if (went.length !== stops.length - 1 || !went.every((l, n) => same(l.args.from, stops[n]!) && same(l.args.to, stops[n + 1]!))) continue;
    const amounts = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter((l) => same(l.address, mana)) });
    const sum = (side: "from" | "to", who: string) => amounts.filter((l) => same(l.args[side], who)).reduce((total, l) => total + l.args.value, 0n);
    return { hash: receipt.transactionHash, paid: sum("from", buyer), received: sum("to", seller) };
  }
  return undefined;
}

/** What `who` lets the Shop's contracts move: its MANA, and its items of `collection`, one entry for each contract it lets. */
export async function permissionsOn(chain: ChainClient, who: Hex, collection: Hex): Promise<string[]> {
  const { mana, spenders } = placeOf(chain.chain.id);
  const on = await Promise.all(
    spenders.flatMap((spender) => [
      chain.readContract({ address: mana, abi: erc20Abi, functionName: "allowance", args: [who, spender] }).then((wei) => (wei > 0n ? [`MANA for ${spender}`] : [])),
      chain.readContract({ address: collection, abi: erc721Abi, functionName: "isApprovedForAll", args: [who, spender] }).then((yes) => (yes ? [`items for ${spender}`] : [])),
    ]),
  );
  return on.flat();
}

/** The MANA `who` spent in the block of a purchase. Undefined while the RPC doesn't have that block. */
export async function manaSpentAt(chain: ChainClient, who: Hex, block: bigint): Promise<{ spent: bigint } | undefined> {
  const at = (blockNumber: bigint) => chain.readContract({ address: placeOf(chain.chain.id).mana, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber });
  return Promise.all([at(block - 1n), at(block)]).then(([was, is]) => ({ spent: was - is }), () => undefined);
}
