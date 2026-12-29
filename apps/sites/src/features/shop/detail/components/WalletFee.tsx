// The ETH a connected wallet pays a purchase's network fee with on Ethereum, in the dialogs paid in MANA only
// (LandTradeBuy, LegacyOrderBuy): read before Buy, so that a wallet short of it learns so here, not from its wallet.
import { ShopEthereumFundsCheck, type ShopEthereumFunds } from "@dcl/one-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { DialogWarning } from "../../checkout/components/CheckoutDialog";
import { readEthereumFee } from "../../market/ethereum/purchase";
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

/** `read`, or null once `ms` pass or it fails: never longer than that, and never an error. */
function byDeadline<T>(read: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    read.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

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
    queryFn: () => byDeadline(readEthereumFee({ ...purchase!, item: NO_ITEM } as Bought, account!, chain!, sleep), WALLET_FEE_DEADLINE_MS),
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

/** When the fee and the ETH are read again by themselves: while the ETH falls short, so Buy comes back once more arrives. */
export const walletFeeRecheck = (eth: ShopEthereumFunds["eth"] | undefined): number | false => (isShort(eth) ? WALLET_FEE_RECHECK_MS : false);

/**
 * What a reading stands as, given the one it replaces: a reading again that can't tell the ETH keeps a shortfall the last
 * one knew, so Buy stays off and the ETH is still read again. Only a first reading that can't tell leaves Buy as it was.
 */
export const keptReading = (read: ShopEthereumFunds["eth"], known: ShopEthereumFunds["eth"] | undefined): ShopEthereumFunds["eth"] =>
  (read !== null && read.balance !== null) || !isShort(known) ? read : known!;

/** `account`'s ETH on `chainId` against the fee of `purchase`, read again while it falls short. */
export function useWalletFee(purchase: WalletFeePurchase | null, account: string | null, chainId: ChainId): WalletFee {
  const qc = useQueryClient();
  const options = walletFeeQuery(purchase, account, chainId);
  // Also each time the page comes back into view: the buyer may have just added ETH from the wallet.
  const query = useQuery({
    ...options,
    queryFn: async () => keptReading(await options.queryFn(), qc.getQueryData<ShopEthereumFunds["eth"]>(options.queryKey)),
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
  if (!fee.short || fee.eth === null) return null;
  return (
    <>
      {manaShort ? null : (
        <DialogWarning testId="wallet-fee-short" title="You don't have enough ETH for the network fee">
          Add ETH to your wallet on <b>{chainLabel(chainId)}</b>. You can buy once it arrives.
        </DialogWarning>
      )}
      <ShopEthereumFundsCheck funds={{ mana: { needed: 0n, balance: 0n }, eth: fee.eth }} feeOnly walletFee onRetry={fee.reread} />
    </>
  );
}
