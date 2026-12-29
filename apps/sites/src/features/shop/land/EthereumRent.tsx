// An email account's rent of a LAND or an Estate on Ethereum, from its own address: the purchase store's `rent`
// (market/ethereum), from the rent page's period. Its MANA and ETH are checked first, then the rent is confirmed with the
// days it takes and its fee, then how it goes, on the Ethereum screens the account's purchases use. What was sent is the
// store's: closing and opening the dialog again, or a reload, comes back to it.
import { ShopEthereumChecks, ShopEthereumNotice, ShopEthereumReview, ShopEthereumSend, shopEthereumWaits, type ShopEthereumItem } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { readEstateAsShown } from "@shop/land/estate";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import type { RentalListing } from "@shop/land/rentalTerms";
import { DialogWarning, useLeaveHold } from "../checkout/components/CheckoutDialog";
import { readsAgainOnOpen } from "../detail/lib/ethereumPay";
import { useEthereumFunding } from "../mana/useEthereumFunding";
import { rentSent, type KeptRent } from "../market/ethereum/persisted";
import { useEthereumPurchase, type EthereumPurchaseEnv } from "../market/ethereum/useEthereumPurchase";
import { rentKey, type EthereumPurchase } from "../market/ethereum/venue";
import { AddressCard } from "../market/components/tokenDialog";
import { otherChain } from "../market/purchase/recipient";
import { RentOperator } from "./RentOperator";
import { useResource } from "./useResource";

/** Failures the account saw with the dialog open: opening it again reviews the rent again. */
const seenFailures = new WeakSet<object>();

export type EthereumRentProps = {
  /** The rent to review, or one this browser kept and only follows (`keptRent`). */
  rent: { rental: RentalListing; index: number; estate: { parcels: readonly { x: number; y: number }[] } | null } | KeptRent;
  item: ShopEthereumItem;
  /**
   * The rent went through: the page shows the LAND rented, with its transaction, the days it was rented for and when it was
   * sent (epoch ms), if known.
   */
  onRented(txUrl: string | null, days: number | null, since: number | null): void;
  onClose(): void;
  env?: EthereumPurchaseEnv;
};

export function EthereumRent({ rent, item, onRented, onClose, env }: EthereumRentProps) {
  const { account } = useShopWallet();
  const kept = "kind" in rent ? rent : null;
  const asked = "kind" in rent ? null : rent;
  // Who will deploy to it while it is rented: chosen first, as the review reads what is at that address. A kept rent has its own.
  const [operator, setOperator] = useState<string | null>(null);
  // An Estate is rented with the parcels the page shows: read again, with its fingerprint, before the review.
  const estate = useResource(
    asked?.estate ? (signal) => readEstateAsShown(rpcReader(asked.rental.chainId), asked.rental.contractAddress, asked.rental.tokenId, asked.estate!.parcels, signal) : null,
    [asked?.rental.id, asked?.estate],
  );
  const purchase = useMemo<EthereumPurchase | null>(() => {
    if (kept) return { kind: "kept", key: kept.key, item: kept.item };
    if (!asked || operator === null) return null;
    const period = asked.rental.periods[asked.index];
    if (!period) return null;
    const base = { kind: "rent" as const, rental: asked.rental, index: asked.index, days: period.maxDays, operator, item };
    if (!asked.estate) return base;
    if (estate.status !== "ready" || !estate.data?.asShown) return null;
    return { ...base, fingerprint: estate.data.fingerprint, parcels: asked.estate.parcels.length };
  }, [kept, asked, operator, item, estate.status, estate.data]);
  // What was sent stays on screen if the switch goes off while it goes (`staysOnceSent`): the rent's end still reaches the page.
  const view = useEthereumPurchase(purchase, env, { staysOnceSent: true });
  useLeaveHold(view.mustStayOpen);
  const [reviewing, setReviewing] = useState(false);
  // Whether this dialog sent its own rent: until then, a rent it shows on its way was sent earlier (another period, or
  // operator, of the same LAND, which the store goes on following), and the screen says so.
  const [confirmed, setConfirmed] = useState(false);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || purchase === null) return;
    opened.current = true;
    if (readsAgainOnOpen(view, view.send !== null && seenFailures.has(view.send))) void view.refresh();
  }, [purchase, view]);
  useEffect(() => {
    if (view.send?.kind === "failed") seenFailures.add(view.send);
  }, [view.send]);
  const funding = useEthereumFunding({ account, free: view.send === null || view.send.kind === "fee-moved", refresh: () => void view.refresh() });
  const close = () => {
    if (!view.mustStayOpen) onClose();
  };
  // A rent the network lost, with no new try to take its place (one only followed from its records): it can be put away,
  // so the page stops opening on it.
  const canPutAway = view.dismiss !== null && !view.tryAgain;
  const [notPutAway, setNotPutAway] = useState(false);
  const putAway = () => {
    setNotPutAway(false);
    void view.dismiss?.().then(onClose, () => setNotPutAway(true));
  };
  const rented = view.done?.kind === "rented";
  // The days of the rent that went through, which the account's records name: a rent the dialog followed may not be the
  // period the page has chosen since. The chosen period's, or a kept rent's, only when no record says.
  const key = kept ? kept.key : asked ? rentKey(asked.rental.chainId, asked.rental.contractAddress, asked.rental.tokenId) : null;
  const sent = rented && account && key ? rentSent(account, key, env?.records) : null;
  const days = sent?.days ?? (asked ? (asked.rental.periods[asked.index]?.maxDays ?? null) : (kept?.days ?? null));
  const told = useRef(false);
  useLayoutEffect(() => {
    if (!rented || told.current) return;
    told.current = true;
    onRented(view.txUrl, days, sent?.sentAt ?? null);
  }, [rented, onRented, view.txUrl, days, sent?.sentAt]);

  if (rented) return null;
  if (asked && operator === null && account) return <RentOperator account={account} subject={item.name} onContinue={setOperator} onClose={onClose} />;
  if (asked?.estate && estate.status === "error") return <ShopEthereumNotice reason="estate-unread" forRent onRetry={estate.reload} onClose={onClose} />;
  if (asked?.estate && estate.status === "ready" && estate.data && !estate.data.asShown) return <ShopEthereumNotice reason="estate-changed" forRent onClose={onClose} />;
  const nothingSent = view.send === null || (view.send.kind === "failed" && view.send.steps.every((step) => step.state === "waiting"));
  // A try whose fee moved before its approval went is behind the other send too, as one that never started is.
  const nothingWent = nothingSent || (view.send?.kind === "fee-moved" && view.send.steps.every((step) => step.state === "waiting"));
  if (view.historyBlocked && nothingSent) return <ShopEthereumNotice reason="history" forRent onRetry={() => void view.refresh()} onClose={onClose} />;
  // A card purchase of ETH or MANA open for the new fee keeps its screen, and its result, over that notice.
  if (funding.dialog) return funding.dialog;
  if (view.waitsForAnother && nothingWent) return <ShopEthereumNotice reason="waits" forRent txUrl={view.waitsForAnother.txUrl} onRetry={() => void view.refresh()} busy={view.busy} onClose={onClose} />;
  // A failure (a step of it was kept) or a new fee that a new read finds behind another send: the screen says so, links that
  // send and reads again, as the notice would over nothing sent.
  const keptBehind = (view.send?.kind === "failed" || view.send?.kind === "fee-moved") && !!view.waitsForAnother;
  if (view.send)
    return (
      <ShopEthereumSend
        purpose="rent"
        state={view.send}
        txUrl={keptBehind ? (view.waitsForAnother?.txUrl ?? null) : view.txUrl}
        usd={view.usd}
        busy={view.busy}
        onConfirmFee={() => void view.confirmFee()}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        waits={keptBehind && shopEthereumWaits(view.waitsForAnother)}
        onCheckAgain={keptBehind || (view.send.kind === "unconfirmed" && !view.tryAgain) ? () => void view.refresh() : undefined}
        onDismiss={canPutAway ? putAway : undefined}
        dismissFailed={notPutAway}
        earlier={asked !== null && !confirmed && (view.send.kind === "sending" || view.send.kind === "unconfirmed")}
        onClose={close}
      />
    );
  if (reviewing && view.review?.rent)
    return (
      <ShopEthereumReview
        purpose="rent"
        item={item}
        {...view.review}
        rentDays={view.review.rent.days}
        details={<RentOperatorRead read={view.review.rent} chainId={(asked ? asked.rental.chainId : Number(kept!.key.split(":")[0])) as ChainId} />}
        usd={view.usd}
        blocked={view.historyBlocked ? "history" : null}
        busy={view.busy}
        onConfirm={() => {
          setConfirmed(true);
          void view.confirm();
        }}
        onClose={close}
      />
    );
  return (
    <ShopEthereumChecks
      purpose="rent"
      subject={`This ${item.kind}`}
      funds={purchase === null ? "checking" : view.funds}
      address={account ?? undefined}
      onBuyMana={funding.onBuyMana}
      onBuyEth={funding.onBuyEth}
      onItsWay={funding.onItsWay}
      onContinue={() => setReviewing(true)}
      onRetry={() => void view.refresh()}
      ethUsd={view.usd.eth}
      onClose={onClose}
    />
  );
}

/**
 * The operator, whole, as the rent names it, and what the review read at its address: a contract, or a contract only on
 * the other chain, may not be able to sign a deployment for the LAND. Nothing is read for the account itself.
 */
function RentOperatorRead({ read, chainId }: { read: { operator: string; contract: boolean; onPolygon: boolean | null }; chainId: ChainId }) {
  const other = chainLabel(otherChain(chainId));
  const network = chainLabel(chainId);
  return (
    <>
      <AddressCard label="Operator" address={read.operator} testId="shop-rent-operator-address" />
      {read.contract ? (
        <DialogWarning testId="shop-rent-operator-contract" alert>
          This address is a contract, and some contracts can&apos;t deploy scenes. Make sure this one can before you rent.
        </DialogWarning>
      ) : read.onPolygon ? (
        <DialogWarning testId="shop-rent-operator-other-chain" alert>
          This address is a contract on {other}, but not on {network}. It may not be able to deploy scenes to this LAND.
        </DialogWarning>
      ) : read.onPolygon === null ? (
        <DialogWarning testId="shop-rent-operator-other-chain-unread">
          We couldn&apos;t check whether this address is a contract on {other}. If it is, it may not be able to deploy scenes to this LAND.
        </DialogWarning>
      ) : null}
    </>
  );
}
