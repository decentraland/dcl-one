// A token page's way into a purchase on Ethereum by an email account (EthereumPay), for the LAND page and the item
// page: whether the page offers it, whether one of this token is already on its way, and the dialog.
import { useQuery } from "@tanstack/react-query";
import { Suspense, useRef, useState, type ReactNode } from "react";

import type { ShopEthereumItem } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { ManaWei } from "@shop/model/money";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useEthereumByEmail } from "../../market/ethereum/capability";
import { persistedEthereumSend } from "../../market/ethereum/persisted";
import { onChain, pageRecords, unresolved } from "../../market/ethereum/records";
import type { EthereumPurchase } from "../../market/ethereum/venue";
import { fetchTrade } from "../../market/lib/trades";
import type { EthereumPayListing } from "../components/EthereumPay";
import { tradeFault } from "./ethereumPay";
import { DialogBoundary, preloadable } from "./preloadable";
import { useReadOnClose } from "./useReadOnClose";

const EthereumPay = preloadable(() => import("../components/EthereumPay"));

/** Whether this page may pay on Ethereum, from the account's own address, for a token of `chainId`. */
export function useSendsOnEthereum(chainId: number | null | undefined): boolean {
  return useEthereumByEmail() && chainId === landChainId();
}

type Options = {
  /** What is on sale on the page, or null when nothing is. */
  listing: EthereumPayListing | null;
  item: ShopEthereumItem;
  subject: string;
  manaQuote?: ManaWei | null;
  /** Reads the page's token again: never while the dialog shows, as the read empties the page and takes it along. */
  onRead(): void;
  onMyItems?(): void;
};

export function useEthereumPay({ listing, item, subject, manaQuote, onRead, onMyItems }: Options): { offered: boolean; underWay: boolean; open(): void; dialog: ReactNode } {
  const offered = useSendsOnEthereum(listing?.chainId);
  const { account } = useShopWallet();
  const [open, setOpen] = useState(false);
  // The last listing the page had: an open dialog stays on it when the page loses its own, or the switch goes off.
  const last = useRef(listing);
  if (listing !== null) last.current = listing;
  const { arm, fire } = useReadOnClose(onRead);
  const active = offered && listing !== null && account !== null;
  const underWay = useUnderWay(active ? listing : null, item, account);
  const close = () => {
    setOpen(false);
    fire();
  };
  return {
    offered: active,
    underWay,
    open: () => setOpen(true),
    // Mounted closed only to follow a purchase on its way: nothing of the sender loads for anyone else.
    dialog:
      last.current !== null && (open || (active && underWay)) ? (
        <DialogBoundary onClose={close}>
          <Suspense fallback={null}>
            <EthereumPay
              open={open}
              subject={subject}
              item={item}
              listing={last.current}
              gone={listing === null}
              manaQuote={manaQuote}
              underWay={underWay}
              onClose={close}
              onBought={() => {
                arm();
                if (!open) fire();
              }}
              onMyItems={onMyItems}
            />
          </Suspense>
        </DialogBoundary>
      ) : null,
  };
}

/** Whether this browser holds a purchase of the listing that hasn't ended. From storage, read on every render. */
function useUnderWay(listing: EthereumPayListing | null, item: ShopEthereumItem, account: string | null): boolean {
  const chain = landChainId() as EthereumChainId;
  const pending = listing !== null && account !== null && pageRecords.show(account).some((record) => unresolved(record) && onChain(record, chain));
  const tradeId = listing?.tradeId ?? null;
  // A trade's purchase is kept under its signature, which the page doesn't hold: read only when something is pending.
  const trade = useQuery({ queryKey: ["ethereum-pay-trade", tradeId], queryFn: () => fetchTrade(tradeId!), enabled: pending && tradeId !== null, retry: false, refetchOnWindowFocus: false });
  if (!pending || listing === null || account === null) return false;
  let purchase: EthereumPurchase;
  if (tradeId === null) {
    const { contractAddress, tokenId, price, chainId, marketplaceAddress } = listing;
    purchase = { kind: "legacy", order: { contractAddress, tokenId, price: price.toString(), chainId, marketplaceAddress }, item };
  } else {
    if (!trade.data || tradeFault(trade.data, listing, true) !== null) return false;
    purchase = { kind: "trade", trade: trade.data, item };
  }
  return persistedEthereumSend(account, purchase, chain)?.some(unresolved) ?? false;
}
