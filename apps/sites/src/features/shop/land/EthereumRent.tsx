// An email account's rent of a LAND or an Estate on Ethereum, from its own address: the purchase store's `rent`
// (market/ethereum), from the rent page's period. In the rent dialog's steps after the period: Review (the account as the
// operator unless Change names another, the network fee), Confirm (the total typed again, which sends the MANA approval and
// the rental in one go), then the approval and the rental on their way. Its MANA and ETH are checked on the Ethereum
// screens the account's purchases use when one is short, and how a send that didn't go as planned stands, there too. What
// was sent is the store's: closing and opening the dialog again, or a reload, comes back to it (a rent kept from before is
// followed on those screens alone).
import { Alert, Button, formatEth, formatUsdAbout, ShopEthereumChecks, ShopEthereumNotice, ShopEthereumReview, ShopEthereumSend, ShopRentDialog, shopEthereumChecks, shopEthereumWaits, type ShopEthereumItem, type ShopEthereumUsd, type ShopRentDetails, type ShopRentItem, type ShopRentStep } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { readEstateAsShown } from "@shop/land/estate";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { shortAddress, sameAddress } from "@shop/model/address";
import { parseTypedMana, typedManaProblem } from "@shop/model/money";
import { DAY_MS, pricePerRent } from "@shop/land/rentalTerms";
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
import { Mana, manaText, shortDateText } from "./format";
import { RentOperator } from "./RentOperator";
import { useResource } from "./useResource";

/** Failures the account saw with the dialog open: opening it again reviews the rent again. */
const seenFailures = new WeakSet<object>();

export type EthereumRentProps = {
  /** The rent to review, or one this browser kept and only follows (`keptRent`). */
  rent: { rental: RentalListing; index: number; estate: { parcels: readonly { x: number; y: number }[] } | null } | KeptRent;
  item: ShopEthereumItem;
  /** The LAND as the rent dialog's steps show it: an asked rent goes on in them. */
  shown?: ShopRentItem;
  /**
   * The rent went through: the page shows the LAND rented, with its transaction, the days it was rented for and when it was
   * sent (epoch ms), if known.
   */
  onRented(txUrl: string | null, days: number | null, since: number | null): void;
  onClose(): void;
  /** Back from Review, to the periods. */
  onBack?(): void;
  env?: EthereumPurchaseEnv;
  /** The page's clock (epoch ms), from which the steps count the period's end. */
  now?: number;
};

export function EthereumRent({ rent, item, shown, onRented, onClose, onBack, env, now }: EthereumRentProps) {
  const { account } = useShopWallet();
  const kept = "kind" in rent ? rent : null;
  const asked = "kind" in rent ? null : rent;
  // Who will deploy to it while it is rented: the account, unless Review's Change named another (the review reads what is
  // at that address). A kept rent has its own.
  const [named, setNamed] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const operator = named ?? (account ? account.toLowerCase() : null);
  // The step of the rent dialog before anything is sent, and the total typed again on Confirm.
  const [stage, setStage] = useState<"review" | "confirm">("review");
  const [typed, setTyped] = useState("");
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

  /** The rent dialog's step for an asked rent, or null where an Ethereum screen says how it stands. */
  function rentSteps(): ReactNode {
    if (!asked || !shown) return null;
    const period = asked.rental.periods[asked.index];
    if (!period) return null;
    const review = view.review;
    const price = review?.price ?? pricePerRent(period);
    const days = review?.rent?.days ?? period.maxDays;
    const balanceWei = view.funds !== "checking" ? view.funds.mana.balance : null;
    // The account pays the network fee in ETH from its own address: its ETH shows beside its MANA.
    const ethWei = view.funds !== "checking" ? (view.funds.eth?.balance ?? null) : null;
    const details: ShopRentDetails = {
      period: `${days} ${days === 1 ? "day" : "days"} · until ${shortDateText((now ?? Date.now()) + days * DAY_MS)}`,
      total: manaText(price),
      operator: operator && account && sameAddress(operator, account) ? `You · ${shortAddress(operator)}` : operator ? shortAddress(operator) : "",
      fee: review ? <RentFee fee={review.fee} usd={view.usd} /> : "Checking…",
    };
    const dialog = (step: ShopRentStep, notice?: ReactNode) => (
      <ShopRentDialog item={shown} step={step} balance={balanceWei !== null ? <Mana wei={balanceWei} /> : undefined} ethBalance={ethWei !== null ? formatEth(ethWei, "down") : undefined} notice={notice} onClose={close} />
    );
    if (view.send) {
      // Only what this dialog sent goes on in its steps; a send of before, and how a send ended, on the Ethereum screens.
      if (!confirmed || view.send.kind !== "sending") return null;
      const approve = view.send.steps.find((step) => step.step === "approve");
      const rental = view.send.steps.find((step) => step.step === "rent");
      if (approve && approve.state !== "confirmed")
        return dialog({ kind: "approval", total: manaText(price), balance: balanceWei !== null ? manaText(balanceWei) : undefined, confirmed: false, txHref: view.txUrl ?? undefined, locked: true, onContinue: () => {}, onBack: () => {} });
      return dialog({ kind: "rent", details, days, busy: rental?.state === "sent" ? RENTAL_CONFIRMING : RENTAL_SENDING, canRent: false, onRent: () => {}, onBack: () => {} });
    }
    // ETH short of the fee, with the card that sells it: said on the step, with Buy ETH. Any other balance short, or one
    // that couldn't be read, on the checks' screen, with what gets more or where to send it.
    const rows = view.funds === "checking" || purchase === null ? null : shopEthereumChecks(view.funds, { ethUsd: view.usd.eth });
    const ethShort = !!rows && rows.mana.state === "ready" && rows.eth.state === "short" && !!funding.onBuyEth;
    if (rows && !rows.ready && !ethShort) return null;
    const ready = !!review && !!rows?.ready && !view.historyBlocked && !view.busy;
    const operatorRead = review?.rent ? <OperatorWarnings read={review.rent} chainId={asked.rental.chainId as ChainId} /> : null;
    const warnings =
      ethShort && rows ? (
        <>
          <Alert
            tone="error"
            role="alert"
            data-testid="shop-rent-eth-short"
            control={
              <Button size="sm" variant="secondary" onClick={funding.onBuyEth}>
                {funding.onItsWay.eth ? "View status" : "Buy ETH"}
              </Button>
            }
          >
            You need more ETH on Ethereum to pay the network fee. <br />
            <DetailLines text={rows.eth.detail} />
          </Alert>
          {operatorRead}
        </>
      ) : (
        operatorRead
      );
    if (stage === "confirm")
      return dialog(
        {
          kind: "confirm",
          details,
          typed,
          onTyped: setTyped,
          typedError: typedManaProblem(typed),
          canContinue: ready && parseTypedMana(typed) === price,
          onContinue: () => {
            setConfirmed(true);
            void view.confirm();
          },
          busy: view.busy ? CHECKING_AGAIN : undefined,
          onBack: () => setStage("review"),
        },
        warnings,
      );
    return dialog(
      {
        kind: "review",
        details: { ...details, onChangeOperator: () => setChanging(true) },
        canContinue: ready,
        onContinue: () => setStage("confirm"),
        onBack: () => (onBack ? onBack() : onClose()),
      },
      warnings,
    );
  }

  if (rented) return null;
  if (asked && changing && account)
    return (
      <RentOperator
        account={account}
        subject={item.name}
        onContinue={(chosen) => {
          setNamed(chosen);
          setChanging(false);
          setStage("review");
        }}
        onClose={() => setChanging(false)}
      />
    );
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
  // An asked rent goes on in the rent dialog's steps: the review and the total typed again before it is sent, the approval
  // and the rental while they go. What else a send comes to is said on the Ethereum screens below.
  const steps = asked && shown ? rentSteps() : null;
  if (steps) return steps;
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
  if (kept && reviewing && view.review?.rent)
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
      onContinue={() => (asked ? undefined : setReviewing(true))}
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

/** What the rent dialog's last step waits for while an email account's rental goes. */
const RENTAL_SENDING = "Sending your rental…";
const RENTAL_CONFIRMING = "Your rental was sent. Waiting for the network to confirm it…";
/** What Confirm waits for while the store reads the rent again before it sends it. */
const CHECKING_AGAIN = "Checking the rental again before it is sent…";

/** The ETH unit the fee is shown to (four decimals), which its dollars are worked out from. */
const FEE_UNIT = 10n ** 14n;

/** A check's detail on two lines, as the balances screen draws it: about the fee, then the most and the balance. A space
 * before the break keeps the two apart when read out. */
function DetailLines({ text }: { text: string }) {
  const [first, second] = text.split("\n");
  if (second === undefined) return <>{text}</>;
  return (
    <>
      {first} <br />
      {second}
    </>
  );
}

/** The network fee of the rent's steps together: about it, in dollars when there is a rate, and at most. */
function RentFee({ fee, usd }: { fee: { likely: bigint; max: bigint }; usd: ShopEthereumUsd }) {
  // From the figure as it reads (rounded up), so the two never read cents apart.
  const dollars = formatUsdAbout(((fee.likely + FEE_UNIT - 1n) / FEE_UNIT) * FEE_UNIT, usd.eth);
  const most = `up to ${formatEth(fee.max, "up")}`;
  return (
    <>
      About {formatEth(fee.likely, "up")} ETH ({dollars ? `${dollars}, ${most}` : most})
    </>
  );
}

/**
 * What the review read at the operator's address, on the rent dialog's steps: a contract, or a contract only on the other
 * chain, may not be able to sign a deployment for the LAND. Nothing is read for the account itself.
 */
function OperatorWarnings({ read, chainId }: { read: { contract: boolean; onPolygon: boolean | null }; chainId: ChainId }) {
  const other = chainLabel(otherChain(chainId));
  const network = chainLabel(chainId);
  return read.contract ? (
    <Alert tone="warning" role="alert" data-testid="shop-rent-operator-contract">
      This address is a contract, and some contracts can&apos;t deploy scenes. Make sure this one can before you rent.
    </Alert>
  ) : read.onPolygon ? (
    <Alert tone="warning" role="alert" data-testid="shop-rent-operator-other-chain">
      This address is a contract on {other}, but not on {network}. It may not be able to deploy scenes to this LAND.
    </Alert>
  ) : read.onPolygon === null ? (
    <Alert tone="warning" data-testid="shop-rent-operator-other-chain-unread">
      We couldn&apos;t check whether this address is a contract on {other}. If it is, it may not be able to deploy scenes to this LAND.
    </Alert>
  ) : null;
}
