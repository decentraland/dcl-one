import { manaToken } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { formatMana, manaWei } from "@shop/model/money";
import { z } from "zod";

import { browserProvider, web3Usable } from "../auth/shop-wallet";
import type { AuthIdentity } from "../auth/types";
import type { Eip1193Provider } from "../auth/wallet";
import { CatalystError, getJSON, postPublicJSON } from "../catalyst/client";
import { ETH_ADDRESS_RE } from "../catalyst/format/address";

export type WalletNetwork = "ethereum" | "polygon";

export const WALLET_NETWORKS = {
  ethereum: { chainId: CHAIN.ETHEREUM, relay: "mainnet", index: "ethereum" },
  polygon: { chainId: CHAIN.POLYGON, relay: "polygon", index: "matic" },
} as const satisfies Record<WalletNetwork, { chainId: number; relay: string; index: string }>;

type EthCall = { to: string; data: string };
type OwnWallet = Pick<Eip1193Provider, "request">;

const BALANCE_OF = "0x70a08231";

function balanceOfCall(account: string, network: WalletNetwork): EthCall {
  if (!ETH_ADDRESS_RE.test(account)) throw new RangeError("Not a wallet address");
  const owner = account.slice(2).toLowerCase().padStart(64, "0");
  return { to: manaToken(WALLET_NETWORKS[network].chainId).address, data: `${BALANCE_OF}${owner}` };
}

/** A `uint256` reply as decimal wei. An empty reply (`0x`: no MANA contract answered) is a failed read, not zero. */
function weiOf(result: unknown): string {
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(result)) {
    throw new Error("The balance read returned no amount");
  }
  return BigInt(result).toString();
}

const RpcReplySchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional() }).nullish(),
});

/** The relay answers a network it has no upstream for with a JSON-RPC error, not an HTTP one. */
async function readThroughRelay(network: WalletNetwork, call: EthCall, signal?: AbortSignal): Promise<string> {
  const raw = await postPublicJSON(
    `/rpc/${WALLET_NETWORKS[network].relay}`,
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [call, "latest"] },
    { signal },
  );
  const reply = RpcReplySchema.parse(raw);
  if (reply.error) throw new Error(reply.error.message ?? "The balance read failed");
  return weiOf(reply.result);
}

async function readThroughOwnWallet(
  wallet: OwnWallet,
  account: string,
  network: WalletNetwork,
  call: EthCall,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const accounts = await wallet.request({ method: "eth_accounts" });
  signal?.throwIfAborted();
  const listed =
    Array.isArray(accounts) &&
    accounts.some((entry) => typeof entry === "string" && entry.toLowerCase() === account.toLowerCase());
  if (!listed) throw new Error("The wallet does not list this account");
  const chain = await wallet.request({ method: "eth_chainId" });
  signal?.throwIfAborted();
  if (Number.parseInt(String(chain), 16) !== WALLET_NETWORKS[network].chainId) {
    throw new Error("The wallet is on another network");
  }
  const result = await wallet.request({ method: "eth_call", params: [call, "latest"] });
  signal?.throwIfAborted();
  return weiOf(result);
}

export function ownWalletOf(identity: Pick<AuthIdentity, "signer">): OwnWallet | null {
  return web3Usable(identity) ? browserProvider() : null;
}

type BalanceOptions = { signal?: AbortSignal; ownWallet?: () => OwnWallet | null };

export async function fetchManaBalance(
  account: string,
  network: WalletNetwork,
  opts: BalanceOptions = {},
): Promise<string> {
  const call = balanceOfCall(account, network);
  try {
    return await readThroughRelay(network, call, opts.signal);
  } catch (relayError) {
    opts.signal?.throwIfAborted();
    const wallet = opts.ownWallet?.();
    if (!wallet) throw relayError;
    try {
      return await readThroughOwnWallet(wallet, account, network, call, opts.signal);
    } catch {
      opts.signal?.throwIfAborted();
      throw relayError;
    }
  }
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const index = z.number().int().nonnegative();
const TransferSchema = z.object({
  blockNumber: index,
  logIndex: index,
  transactionHash: z.string().regex(HASH),
  from: z.string().regex(ETH_ADDRESS_RE),
  to: z.string().regex(ETH_ADDRESS_RE),
  amount: z.string().regex(/^\d+$/),
  timestamp: index,
});
const TransfersCursorSchema = z.object({ beforeBlock: index, beforeLog: index });
const TransfersPageSchema = z.object({
  data: z.array(TransferSchema),
  next: TransfersCursorSchema.nullish(),
});

export type ManaTransfersCursor = z.infer<typeof TransfersCursorSchema>;

export type ManaTransfer = {
  id: string;
  hash: string;
  direction: "sent" | "received";
  counterparty: string;
  amount: string;
  at: number;
};

export type ManaTransfersPage = { transfers: ManaTransfer[]; next: ManaTransfersCursor | null };

export const MANA_TRANSFERS_PAGE_SIZE = 20;

type TransfersOptions = { cursor?: ManaTransfersCursor | null; signal?: AbortSignal };

export async function fetchManaTransfers(
  account: string,
  network: WalletNetwork,
  opts: TransfersOptions = {},
): Promise<ManaTransfersPage> {
  if (!ETH_ADDRESS_RE.test(account)) throw new RangeError("Not a wallet address");
  const self = account.toLowerCase();
  const raw = await getJSON<unknown>("/marketplace-api/v1/mana/transfers", {
    readErrorBody: true,
    query: {
      network: WALLET_NETWORKS[network].index,
      address: self,
      limit: MANA_TRANSFERS_PAGE_SIZE,
      beforeBlock: opts.cursor?.beforeBlock,
      beforeLog: opts.cursor?.beforeLog,
    },
    signal: opts.signal,
  });
  const page = TransfersPageSchema.parse(raw);
  return {
    transfers: page.data.map((row) => {
      const sent = row.from.toLowerCase() === self;
      return {
        id: `${row.blockNumber}:${row.logIndex}`,
        hash: row.transactionHash,
        direction: sent ? "sent" : "received",
        counterparty: (sent ? row.to : row.from).toLowerCase(),
        amount: row.amount,
        at: row.timestamp * 1000,
      };
    }),
    next: page.next ?? null,
  };
}

/** The current endpoint distinguishes an unavailable index from a transient 503 by its response body. */
export function isHistoryUnavailable(error: unknown): boolean {
  return (
    error instanceof CatalystError &&
    error.status === 503 &&
    error.serverMessage &&
    error.message === "MANA transfer history is synchronizing"
  );
}

const WEI_PER_HUNDREDTH = 10n ** 16n;

export function formatManaAmount(wei: string): string {
  const value = BigInt(wei);
  if (value > 0n && value < WEI_PER_HUNDREDTH) return "< 0.01";
  return formatMana(manaWei(value), { group: true, decimals: 2 });
}
