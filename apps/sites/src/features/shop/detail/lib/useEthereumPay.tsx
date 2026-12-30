// A token page's way into a purchase on Ethereum by an email account (EthereumPay), for the LAND page and the item
// page: whether the page offers it, whether one of this token is already on its way, and the dialog.
import { Suspense, useRef, useState, type ReactNode } from "react";

import type { ShopEthereumItem } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isNameRegistrar } from "@shop/land/contracts";
import type { ManaWei } from "@shop/model/money";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useEthereumByEmail } from "../../market/ethereum/capability";
import { keptPurchase } from "../../market/ethereum/persisted";
import type { EthereumPayListing, KeptPurchase } from "../components/EthereumPay";
import { DialogBoundary, preloadable } from "./preloadable";
import { useReadOnClose } from "./useReadOnClose";

const EthereumPay = preloadable(() => import("../components/EthereumPay"));

type Sold = { chainId: number; contractAddress: string } | null | undefined;

/** Whether this page may buy `sold` on Ethereum, from the account's own address: the token or the item on the page, or null until it is read. */
export function useBuysOnEthereum(sold: Sold): boolean {
  const capable = useEthereumByEmail();
  return capable && !!sold && sold.chainId === landChainId();
}

/** Whether it may do the rest there too: make an offer on it, sell it, rent it. Not yet for a NAME, which an email account buys, transfers and takes off sale. */
export function useSendsOnEthereum(sold: Sold): boolean {
  const buys = useBuysOnEthereum(sold);
  return buys && !isNameRegistrar(sold!.contractAddress);
}

type Token = { chainId: number; contractAddress: string; tokenId: string };

type Options = {
  /** The page's token, also while nothing of it is on sale; null until the page has read it. */
  token: Token | null;
  /** What is on sale on the page, or null when nothing is. */
  listing: EthereumPayListing | null;
  /** It was reported as stolen: a purchase open on it goes no further, and says so. */
  reported?: boolean;
  item: ShopEthereumItem;
  subject: string;
  manaQuote?: ManaWei | null;
  /** Reads the page's token again: never while the dialog shows, as the read empties the page and takes it along. */
  onRead(): void;
  onMyItems?(): void;
};

/** `offered`: the page has something to open, a purchase to make or (`underWay`) one this browser already sent. */
export function useEthereumPay({ token, listing, reported, item, subject, manaQuote, onRead, onMyItems }: Options): { offered: boolean; underWay: boolean; open(): void; dialog: ReactNode } {
  const capable = useBuysOnEthereum(token);
  const { account } = useShopWallet();
  const [open, setOpen] = useState(false);
  // The last listing the page had: an open dialog stays on it when the page loses its own, or the switch goes off.
  const last = useRef(listing);
  if (listing !== null) last.current = listing;
  const { arm, fire } = useReadOnClose(onRead);
  const [kept, forget] = useKeptPurchase(capable ? token : null, item, account);
  const offered = capable && account !== null && (listing !== null || kept !== null);
  const close = () => {
    setOpen(false);
    forget();
    fire();
  };
  return {
    offered,
    underWay: kept !== null,
    open: () => setOpen(true),
    // Mounted closed only to follow a purchase on its way: nothing of the sender loads for anyone else.
    dialog:
      token !== null && (last.current !== null || kept !== null) && (open || (offered && kept !== null)) ? (
        <DialogBoundary onClose={close}>
          <Suspense fallback={null}>
            <EthereumPay
              open={open}
              subject={subject}
              item={item}
              token={token}
              listing={last.current}
              gone={listing === null}
              reported={reported}
              manaQuote={manaQuote}
              kept={kept}
              onClose={close}
              onBought={() => {
                arm();
                if (open) return;
                forget();
                fire();
              }}
              onMyItems={onMyItems}
            />
          </Suspense>
        </DialogBoundary>
      ) : null,
  };
}

/**
 * The purchase of `token` this browser sent and hasn't seen end, whatever the page has on sale now. Found in storage on
 * every render, and then held: storage stops naming it once it ends, and one that failed with the dialog closed still
 * has to be told. `forget` lets go of it when the buyer has seen how it stands, unless it is still on its way.
 */
function useKeptPurchase(token: Token | null, item: ShopEthereumItem, account: string | null): [KeptPurchase | null, () => void] {
  const of = token && account ? [account.toLowerCase(), token.chainId, token.contractAddress.toLowerCase(), token.tokenId].join("|") : null;
  const [held, setHeld] = useState<{ of: string; purchase: KeptPurchase } | null>(null);
  const found = token && account ? keptPurchase(account, token, item) : null;
  const current = held !== null && held.of === of ? held.purchase : null;
  if (of !== null && found !== null && found.key !== current?.key) setHeld({ of, purchase: found });
  return [current ?? found, () => setHeld(null)];
}
