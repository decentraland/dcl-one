// The ETH a connected wallet pays a purchase's network fee with on Ethereum, in the dialogs paid in MANA only
// (LandTradeBuy, LegacyOrderBuy): read before Buy, so that a wallet short of it learns so here, not from its wallet.
import { ShopEthereumFundsCheck, type ShopEthereumFunds } from "@dcl/one-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bounded } from "@web-core/bounded";

import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { DialogWarning } from "../../checkout/components/CheckoutDialog";
import { readEthereumFee, readEthereumHeld } from "../../market/ethereum/purchase";
import { useEthUsd } from "../../market/ethereum/usd";
import type { EthereumPurchase } from "../../market/ethereum/venue";

type Bought = Extract<EthereumPurchase, { kind: "legacy" | "trade" }>;

/** What the dialogs buy: a legacy order or a trade, as an email account's purchase names them (`EthereumPay`), without the item its screens show. */
export type WalletFeePurchase = Bought extends infer P ? (P extends Bought ? Omit<P, "item"> : never) : never;

/** The item only names a purchase on an email account's screens: the fee read shows nothing. */
const NO_ITEM = { name: "", kind: "" };

/** How long a reading stands, and how often the fee and the ETH are read again while the ETH falls short. */
export const WALLET_FEE_RECHECK_MS = 15_000;

/** How long Buy waits for the fee and the ETH: a node that hasn't answered by then counts as unread, and Buy works as before. */
export const WALLET_FEE_DEADLINE_MS = 8_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What tells one purchase's fee from another's: the trade, or the order with its price (which decides whether an approval
 * is needed) and an Estate's fingerprint (which changes the call). Read off the listing, so it never throws while rendering.
 */
function feeSubject(purchase: WalletFeePurchase): readonly (string | null)[] {
  if (purchase.kind === "trade") return ["trade", purchase.trade.id];
  const { contractAddress, tokenId, price, marketplaceAddress } = purchase.order;
  return ["legacy", contractAddress.toLowerCase(), tokenId, price, marketplaceAddress?.toLowerCase() ?? null, purchase.fingerprint ?? null];
}

/**
 * The reading's key and how it is read: one per account, chain and purchase, so a reading never stands for another account
 * or listing. Only on Ethereum; elsewhere nothing is read.
 */
export function walletFeeQuery(purchase: WalletFeePurchase | null, account: string | null, chainId: ChainId) {
  const chain = isEthereumChain(chainId) ? (chainId as EthereumChainId) : null;
  const on = purchase !== null && account !== null && chain !== null;
  return {
    queryKey: ["wallet-eth-fee", chainId, account?.toLowerCase() ?? null, ...(purchase ? feeSubject(purchase) : [])] as const,
    enabled: on,
    staleTime: WALLET_FEE_RECHECK_MS,
    queryFn: () => bounded(readEthereumFee({ ...purchase!, item: NO_ITEM } as Bought, account!, chain!, sleep), WALLET_FEE_DEADLINE_MS).catch(() => null),
    /** The account's ETH alone, null when it can't be told in time (`readEthereumHeld`). */
    held: () => bounded(readEthereumHeld(account!, chain!, sleep), WALLET_FEE_DEADLINE_MS).catch(() => null),
  };
}

export type WalletFee = {
  /** The fee and the ETH, once read; null when they couldn't be told, which is never read as short. */
  eth: ShopEthereumFunds["eth"];
  /** The ETH read is less than the fee the purchase is likely to cost: Buy waits for more. */
  short: boolean;
  /** Read for the first time, for this account and purchase. */
  reading: boolean;
  /** Reads them again, dropping the reading meanwhile (once an approval lands, the fee changes). */
  reread(): void;
};

const isShort = (eth: ShopEthereumFunds["eth"] | undefined): boolean => !!eth && eth.balance !== null && eth.balance < eth.likelyFee;

/** A reading that can't tell the ETH: no fee, or no balance. */
const untold = (eth: ShopEthereumFunds["eth"]): boolean => eth === null || eth.balance === null;

/** When the fee and the ETH are read again by themselves: while the ETH falls short, so Buy comes back once more arrives. */
export const walletFeeRecheck = (eth: ShopEthereumFunds["eth"] | undefined): number | false => (isShort(eth) ? WALLET_FEE_RECHECK_MS : false);

/**
 * What a reading stands as, given the one it replaces and, when that one was short, the account's ETH read alone (`held`).
 * A reading again that can't tell the ETH sets what it could read against what the last one knew: the fee it read, or
 * else the last one's, against the ETH read alone, or else the last balance. So a node that didn't answer keeps Buy off,
 * and ETH that arrives lets it go even while the fee can't be told (the listing gone, say), which the purchase then finds
 * out. An account that now has code is told nothing, as on a first reading; and only a first reading that can't tell
 * leaves Buy as it was.
 */
export function keptReading(read: ShopEthereumFunds["eth"], known: ShopEthereumFunds["eth"] | undefined, held: bigint | null | "not-its-own" = null): ShopEthereumFunds["eth"] {
  if (!untold(read) || !isShort(known)) return read;
  if (held === "not-its-own") return null;
  const fee = read ?? known!;
  return { likelyFee: fee.likelyFee, maxFee: fee.maxFee, balance: held ?? known!.balance };
}

/** `account`'s ETH on `chainId` against the fee of `purchase`, read again while it falls short. */
export function useWalletFee(purchase: WalletFeePurchase | null, account: string | null, chainId: ChainId): WalletFee {
  const qc = useQueryClient();
  const { held, ...options } = walletFeeQuery(purchase, account, chainId);
  // Also each time the page comes back into view: the buyer may have just added ETH from the wallet.
  const query = useQuery({
    ...options,
    queryFn: async () => {
      const read = await options.queryFn();
      const known = qc.getQueryData<ShopEthereumFunds["eth"]>(options.queryKey);
      return keptReading(read, known, untold(read) && isShort(known) ? await held() : null);
    },
    refetchInterval: (q) => walletFeeRecheck(q.state.data),
    refetchOnWindowFocus: "always",
  });
  const eth = query.data ?? null;
  return {
    eth,
    short: isShort(eth),
    reading: options.enabled && query.isPending && query.isFetching,
    reread: () => void qc.resetQueries({ queryKey: options.queryKey, exact: true }),
  };
}

/** Read out while the purchase waits for the fee; on screen, Buy shows it. */
export const CHECKING_FEE = "Checking the network fee…";

/**
 * Why Buy waits: the wallet's ETH on the purchase's network doesn't cover the fee. Nothing while it does, or can't be told.
 * `manaShort`: the MANA notice above already says why Buy is off, so only the ETH row shows, saying ETH is needed too.
 */
export function WalletFeeNote({ fee, chainId, manaShort = false }: { fee: WalletFee; chainId: ChainId; manaShort?: boolean }) {
  // Read only while the row shows: the fee is also shown in USD once ETH/USD is known.
  const ethUsd = useEthUsd(fee.short && fee.eth !== null);
  if (!fee.short || fee.eth === null) return null;
  return (
    <>
      {manaShort ? null : (
        <DialogWarning testId="wallet-fee-short" title="You don't have enough ETH for the network fee">
          Add ETH to your wallet on <b>{chainLabel(chainId)}</b>. You can buy once it arrives.
        </DialogWarning>
      )}
      <ShopEthereumFundsCheck funds={{ mana: { needed: 0n, balance: 0n }, eth: fee.eth }} feeOnly walletFee onRetry={fee.reread} ethUsd={ethUsd} />
    </>
  );
}
