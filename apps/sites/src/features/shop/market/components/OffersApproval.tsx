// The open offers an email account has on Ethereum, when the marketplace may no longer take all of what they add up to: a
// purchase there uses the same authorization. Over its own offers, it says so and authorizes them again, with nothing to sign.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Alert, ShopApproveOffers, ShopEthereumNotice, ShopEthereumSend, shopEthereumWaits, ShopOffersUnauthorized } from "@dcl/one-ui";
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

/** Only for the account's own offers, where it can pay on Ethereum: nothing is read for anyone else. */
export function OffersApproval({ address, env }: { address: string; env?: EthereumPurchaseEnv }) {
  const { account } = useShopWallet();
  const pays = useEthereumByEmail();
  return pays && account !== null && sameAddress(account, address) ? <OwnOffers key={account} account={account} env={env} /> : null;
}

function OwnOffers({ account, env }: { account: string; env?: EthereumPurchaseEnv }) {
  const chainId = landChainId() as EthereumChainId;
  const market = latestOffChainMarketplace(chainId);
  const open = useQuery({
    queryKey: ["open-offers", chainId, account],
    queryFn: () => readOpenOffers({ account: account.toLowerCase(), chainId, spender: market.address }),
    staleTime: 30_000,
    retry: false,
  });
  const total = open.data ? open.data : null;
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
  const nothingSent = view.send === null || (view.send.kind === "failed" && view.send.steps.every((step) => step.state === "waiting"));
  // A failure (a step of it was kept) or a new fee that a new read finds behind another send: the screen says so, links that
  // send and reads again, as the notice would over nothing sent.
  const keptBehind = (view.send?.kind === "failed" || view.send?.kind === "fee-moved") && !!view.waitsForAnother;
  return (
    <>
      {/* Only once it is known to be short, or while its authorization is being followed. */}
      {view.review || view.send ? <ShopOffersUnauthorized total={figure} sent={!nothingSent} onOpen={() => setShown(true)} /> : null}
      {!shown ? null : view.historyBlocked && nothingSent ? (
        <ShopEthereumNotice forOffers reason="history" onRetry={() => void refresh()} onClose={close} />
      ) : view.waitsForAnother && nothingSent ? (
        <ShopEthereumNotice forOffers reason="waits" txUrl={view.waitsForAnother.txUrl} onRetry={() => void refresh()} busy={view.busy} onClose={close} />
      ) : funding.dialog ? (
        funding.dialog
      ) : view.send ? (
        <ShopEthereumSend
          purpose="approval"
          state={view.send}
          txUrl={keptBehind ? (view.waitsForAnother?.txUrl ?? null) : view.txUrl}
          usd={view.usd}
          busy={view.busy}
          onConfirmFee={() => void view.confirmFee()}
          onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
          ethOnItsWay={funding.onItsWay.eth}
          onTryAgain={view.tryAgain ?? undefined}
          waits={keptBehind && shopEthereumWaits(view.waitsForAnother)}
          onCheckAgain={keptBehind || (view.send.kind === "unconfirmed" && !view.tryAgain) ? () => void refresh() : undefined}
          onClose={close}
        />
      ) : (
        <ShopApproveOffers
          total={figure}
          contract={{ name: market.name, href: explorerAddressUrl(chainId, market.address) ?? undefined }}
          funds={view.funds}
          address={account}
          onBuyEth={funding.onBuyEth}
          onItsWay={funding.onItsWay}
          onRetry={() => void refresh()}
          ethUsd={view.usd.eth}
          onConfirm={() => void view.confirm()}
          busy={view.busy}
          onClose={close}
        />
      )}
    </>
  );
}
