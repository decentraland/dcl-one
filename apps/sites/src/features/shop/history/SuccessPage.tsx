// from: shop@2d3bf62:app/src/pages/Success.tsx (+ Success.styles.ts, components/Confetti); marketplace@3bf3662f:webapp/src/components/SuccessPage/SuccessPage.tsx
//       (item, token and NAME successes). Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.
//       Supersedes v2 ui3/src/marketplace/pages/MkSuccessPage.tsx.
import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";

import { ShopPurchaseReceipt } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { useArrivals } from "../market/lib/arrivals";
import { copiesInMyItems, usePurchases } from "../market/lib/confirmed-sales";
import { EnsureQueryClient } from "../checkout/services";
import { grantedPackArt } from "../credits/packArt";
import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { backpackDeepLink, jumpUrl } from "../detail/lib/jump";
import { ReceiptItem } from "./ReceiptItem";
import { isSuccessNavState, loadReceipt, type SuccessNavState } from "./receipt";
import { useSettlement, type OwnershipCheck } from "./useSettlement";

function SuccessScreen({ state }: { state: SuccessNavState }) {
  const wallet = useShopWallet();
  const navigate = useNavigate();
  const items = state.items;
  const first = items[0];
  const ownership: OwnershipCheck | null =
    wallet.account && first?.contractAddress && first.itemId ? { owner: wallet.account, contractAddress: first.contractAddress, itemId: first.itemId } : null;
  const settlement = useSettlement(state.txs, { skip: state.settled, ownership });
  const selfCustody = showsWalletConfirmations(wallet.host?.walletKind ?? null);
  const iap = isIapMode();
  const purchases = usePurchases();
  const arrived =
    !!wallet.account &&
    items.every(({ contractAddress, itemId, chainId }) => !!contractAddress && itemId !== undefined && chainId !== undefined && copiesInMyItems(purchases, { contractAddress, itemId, chainId }, wallet.account!));
  // After a reload, or with a receipt nobody could read, only asking again says they are there.
  useArrivals(arrived ? null : wallet.account);
  const receiptLinks = selfCustody ? state.txs.flatMap((tx) => {
    const href = explorerTxUrl(tx.chainId, tx.hash);
    return href ? [href] : [];
  }) : [];
  return (
    <ShopPurchaseReceipt
      items={items}
      creditsAdded={state.creditsAdded}
      creditsImage={state.creditsAdded ? grantedPackArt(state.creditsAdded) : undefined}
      settlement={settlement}
      receiptLinks={receiptLinks}
      iap={iap}
      arrived={arrived}
      Link={Link}
      onDone={() => navigate(iap ? "/shop/overview" : myItemsRouteFor(items.map((item) => item.category)))}
      launchHref={iap ? backpackDeepLink(items) : jumpUrl()}
    >
      {items.map((item, i) => (
        <li key={`${item.name}-${i}`}>
          <ReceiptItem item={item} />
        </li>
      ))}
    </ShopPurchaseReceipt>
  );
}

function SuccessRoute() {
  const location = useLocation();
  const navState = isSuccessNavState(location.state) ? location.state : null;
  const [stored, setStored] = useState<SuccessNavState | null>();
  useEffect(() => {
    if (!navState) setStored(loadReceipt());
  }, [navState]);
  const state = navState ?? stored;
  if (state === undefined) return null;
  if (!state || state.items.length === 0) return <Navigate to="/shop/items" replace />;
  return <SuccessScreen state={state} />;
}

export default function SuccessPage() {
  return (
    <EnsureQueryClient>
      <SuccessRoute />
    </EnsureQueryClient>
  );
}
