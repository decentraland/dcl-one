// The open offers an email account has on Ethereum, when the marketplace may no longer take all of what they add up to: a
// purchase there uses the same authorization. Over its own offers, it says so and authorizes them again, with nothing to sign.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Alert, Button, ShopApproveOffers, ShopEthereumSend } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { sameAddress } from "@shop/model/address";
import { formatMana } from "@shop/model/money";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import { useEthereumByEmail } from "../ethereum/capability";
import { useEthereumPurchase, type EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { readOpenOffers } from "../purchase/offerAllowance";

export function OffersApproval({ address, env }: { address: string; env?: EthereumPurchaseEnv }) {
  const { account } = useShopWallet();
  const mine = useEthereumByEmail() && account !== null && sameAddress(account, address);
  const chainId = landChainId() as EthereumChainId;
  const market = latestOffChainMarketplace(chainId);
  const open = useQuery({
    queryKey: ["open-offers", chainId, account],
    queryFn: () => readOpenOffers({ account: account!.toLowerCase(), chainId, spender: market.address }),
    enabled: mine,
    staleTime: 30_000,
    retry: false,
  });
  const total = mine && open.data ? open.data : null;
  const purchase = useMemo<EthereumPurchase | null>(
    () => (total === null ? null : { kind: "offer", chainId, open: total, price: 0n, item: { name: "Your open offers", kind: "Offers" } }),
    [chainId, total],
  );
  const view = useEthereumPurchase(purchase, env);
  // The authorization is one per account: its store may still hold what it read for an offer.
  const { refresh } = view;
  const read = useRef(refresh);
  read.current = refresh;
  useEffect(() => {
    if (purchase) void read.current();
  }, [purchase]);

  const [shown, setShown] = useState(false);
  const [authorized, setAuthorized] = useState(false);
  useLeaveHold(shown && view.mustStayOpen);
  const done = view.done?.kind === "approved";
  if (shown && done) {
    setShown(false);
    setAuthorized(true);
  }
  const funding = useEthereumFunding({ account: shown ? account : null, free: view.send === null || view.send.kind === "fee-moved", refresh: () => void refresh() });
  if (total === null) return null;
  if (done) return authorized ? <Alert tone="success">Your open offers on Ethereum are authorized.</Alert> : null;

  const close = () => {
    if (!view.mustStayOpen) setShown(false);
  };
  const figure = formatMana(total, { group: true });
  return (
    <>
      {/* Only once it is known to be short, or while its authorization is being followed. */}
      {view.review || view.send ? (
        <Alert
          tone="warning"
          title="Some of your offers can't be accepted"
          control={
            <Button size="sm" variant="secondary" onClick={() => setShown(true)}>
              {view.send ? "View status" : "Authorize again"}
            </Button>
          }
        >
          Your open offers on Ethereum add up to {figure} MANA, more than you have authorized now.
        </Alert>
      ) : null}
      {!shown ? null : funding.dialog ? (
        funding.dialog
      ) : view.send ? (
        <ShopEthereumSend
          purpose="approval"
          state={view.send}
          txUrl={view.txUrl}
          usd={view.usd}
          busy={view.busy}
          onConfirmFee={() => void view.confirmFee()}
          onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
          ethOnItsWay={funding.onItsWay.eth}
          onTryAgain={view.tryAgain ?? undefined}
          onCheckAgain={view.send.kind === "unconfirmed" && !view.tryAgain ? () => void refresh() : undefined}
          onClose={close}
        />
      ) : (
        <ShopApproveOffers
          total={figure}
          contract={{ name: market.name, href: explorerAddressUrl(chainId, market.address) ?? undefined }}
          funds={view.funds}
          address={account ?? undefined}
          onBuyEth={funding.onBuyEth}
          onItsWay={funding.onItsWay}
          onRetry={() => void refresh()}
          onConfirm={() => void view.confirm()}
          busy={view.busy}
          onClose={close}
        />
      )}
    </>
  );
}
