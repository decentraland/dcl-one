// from: marketplace@f3956826:webapp/src/components/Modals/RentalListingModal/{RentalListingModal,
// AuthorizationStep/AuthorizationStep,InformationStep/InformationStep,CreateOrEditListingStep/CreateOrEditListingStep,
// ConfirmationStep/ConfirmationStep,EditConfirmationStep/EditConfirmationStep}.tsx
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
// List a LAND or an estate for rent, or edit its listing. The Rentals contract must first be approved
// as an operator of the registry (as for selling); editing an open listing is two steps, removing the
// old signature on-chain and signing the new one. Rent is priced in MANA per day; nothing here is
// priced in credits.

import { typedManaProblem } from "@shop/model/money";
import { ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { Alert, Button, CheckboxLabel, InputWebCreatorTools, ShopManaMark } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import type { ShopClient } from "@shop/api/shop";
import { landCategoryOf, landNetwork } from "@shop/land/contracts";
import { addressHref, ensureOperatorApproval, erc721Abi, readContract, TxRevertedError, txHref, walletReader, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { Mana } from "./format";
import {
  daysByPeriod,
  isRentalOpen,
  maxPriceOfPeriods,
  PERIOD_LABEL,
  PERIOD_OPTIONS,
  periodsByDays,
  RENTAL_MIN_PRICE_MANA,
  type PeriodOption,
  type RentalListing,
} from "@shop/land/rentalTerms";
import { listingPeriods, removeRental, upsertRental } from "./rentals";
import { useGoneSignal } from "./useGoneSignal";
import { txOutcome } from "./txText";
import { REPORTED_LINE } from "../detail/reportedToken";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, LoadingBody, ProcessingBody, useLeaveHold } from "../checkout/components/CheckoutDialog";
import { formatDate, manaNetworkOf, useShopAccountKind } from "../market/components/kit";
import { DialogHint, SummaryRows, TokenAsset } from "../market/components/tokenDialog";
import { reportShopFailure } from "../market/lib/failureReport";
import { refuseReported } from "../market/lib/reported";
import { dateAfterToday, dateInputMs, dateInputValue } from "../market/pages/tokenActionUi";
import styles from "../seller/pages/TokenSell.module.css";
import rentStyles from "./RentOnEthereum.module.css";
import "./land.css";
import { reportRentalUpserted } from "../market/lib/funnelEvents";

export type RentalListingAsset = { chainId: number; contractAddress: string; tokenId: string; openRentalId: string | null; name: string; image: string };

export type RentalListingModalProps = {
  asset: RentalListingAsset;
  /** The open listing to edit, or the claimable one to list again; null for a first listing. */
  rental: RentalListing | null;
  /** The LAND can be claimed back and has no open listing: list it again at no cost. */
  listForRentAgain?: boolean;
  /** Reported as stolen: it can't be listed, though its open listing can still be taken down. */
  reported?: boolean;
  account: string;
  provider: Eip1193Provider;
  client?: ShopClient;
  reader?: ChainReader;
  onClose(): void;
  onDone(rental: RentalListing): void;
  /** Remove the open listing instead (the separate remove flow). */
  onRemove?(): void;
  /** The removal's transaction, as it is sent, even when the modal is gone by then: from there on the page watches it. */
  onSent?(txHash: string): void;
  /** The network reverted it while the modal was open, and it may be sent again. */
  onReverted?(txHash: string): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Poll and receipt tuning, for tests. */
  timing?: { poll?: { retries?: number; delayMs?: number }; wait?: { pollMs?: number; timeoutMs?: number } };
};

type Step = "checking" | "authorize" | "again" | "form" | "confirm" | "editConfirm";

const DAY_MS = 86_400_000;

function weiToMana(wei: string): string {
  const w = BigInt(wei);
  const whole = w / 10n ** 18n;
  const frac = (w % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export default function RentalListingModal(props: RentalListingModalProps) {
  return createPortal(<RentalListingDialog {...props} />, document.body);
}

function RentalListingDialog({
  asset,
  rental,
  listForRentAgain = false,
  reported = false,
  account,
  provider,
  client,
  reader,
  onClose,
  onDone,
  onRemove,
  onSent,
  onReverted,
  returnFocusRef,
  timing,
}: RentalListingModalProps) {
  const editing = isRentalOpen(rental);
  const category = landCategoryOf(asset.contractAddress)?.category ?? "parcel";
  const assetWord = category === "estate" ? "Estate" : "parcel";
  const [step, setStep] = useState<Step>("checking");
  const [busy, setBusy] = useState(false);
  useLeaveHold(busy);
  const [problem, setProblem] = useState<{ text: string; tone: "error" | "warning" } | null>(null);
  const [stepOneDone, setStepOneDone] = useState(false);
  /** The removal, once it was sent: it is offered again only if the network reverted it. */
  const [removalHash, setRemovalHash] = useState<string | null>(null);

  const oldPrice = rental ? weiToMana(maxPriceOfPeriods(rental)) : "";
  const oldPeriods = useMemo(() => (rental ? rental.periods.map((p) => periodsByDays[p.maxDays]).filter((p): p is PeriodOption => !!p) : []), [rental]);
  const oldExpiry = rental && editing ? dateInputValue(rental.expiration) : null;
  const [price, setPrice] = useState(oldPrice);
  const [periods, setPeriods] = useState<PeriodOption[]>(oldPeriods);
  const [expiry, setExpiry] = useState(oldExpiry ?? dateInputValue(Date.now() + 30 * DAY_MS));

  useEffect(() => {
    let live = true;
    const r = reader ?? walletReader(provider, asset.chainId);
    readContract<boolean>(r, asset.contractAddress, erc721Abi, "isApprovedForAll", [account, landNetwork(asset.chainId).rentals]).then(
      (approved) => live && setStep(approved ? (listForRentAgain && !editing ? "again" : "form") : "authorize"),
      () => live && setStep("authorize"),
    );
    return () => {
      live = false;
    };
  }, [account, asset.chainId, asset.contractAddress, provider, reader, listForRentAgain, editing]);

  let periodsForListing: ReturnType<typeof listingPeriods> | null = null;
  let priceError: string | null = typedManaProblem(price) ?? null;
  try {
    periodsForListing = price.trim() && !priceError ? listingPeriods(price, periods.length ? periods : [PERIOD_OPTIONS[0]!]) : null;
  } catch (e) {
    priceError = (e as Error).message;
  }
  const expiryMs = dateInputMs(expiry);
  const expiryInvalid = !dateAfterToday(expiry, Date.now());
  const invalid = !periodsForListing || !!priceError || periods.length === 0 || expiryInvalid;
  const changed =
    !editing ||
    oldExpiry !== expiry ||
    price.trim() !== oldPrice ||
    periods.length !== oldPeriods.length ||
    !oldPeriods.every((p) => periods.includes(p));

  // Each step is the owner's confirmation, with a review token of its own (`@shop/model/review`), ended when the modal goes.
  const listings = useReviewAttempts(reported);
  const accountKind = useShopAccountKind();
  const gone = useGoneSignal();
  /** `flow`: what a failure is reported as. Taking the earlier listing down is a removal, as from the removal dialog. */
  const run = async (fn: (review: ReviewToken) => Promise<void>, flow: "list_land_rental" | "remove_land_rental" = "list_land_rental") => {
    setBusy(true);
    setProblem(null);
    try {
      await fn(listings.begin());
    } catch (e) {
      // Stopped by the report, which says so itself.
      if (e instanceof ReviewEndedError) return;
      const out = txOutcome(e);
      // A listing that went through while the index lags is not a failure, and nothing here watches one still confirming,
      // which may yet go through.
      const failed = out.kind !== "indexing" && out.kind !== "pending";
      if (failed) void reportShopFailure({ flow, error: e, chainId: asset.chainId, account: accountKind });
      setProblem({ text: out.text, tone: failed ? "error" : "warning" });
    } finally {
      setBusy(false);
    }
  };

  const back = () => {
    setProblem(null);
    setStep("form");
  };

  const authorize = () =>
    run(async (review) => {
      await refuseReported(asset);
      await ensureOperatorApproval(provider, {
        review,
        chainId: asset.chainId,
        registry: asset.contractAddress,
        owner: account,
        operator: landNetwork(asset.chainId).rentals,
        reader,
        wait: timing?.wait,
      });
      setStep(listForRentAgain && !editing ? "again" : "form");
    });

  const sign = () =>
    run(async (review) => {
      const created = await upsertRental({
        provider,
        review,
        account,
        asset: { chainId: asset.chainId, contractAddress: asset.contractAddress, tokenId: asset.tokenId },
        pricePerDay: price,
        periods,
        expiresAt: expiryMs,
        client,
        reader,
      });
      void reportRentalUpserted({
        nftId: created.nftId,
        assetType: category === "estate" ? "estate" : "parcel",
        rentalId: created.id,
        pricePerDay: created.periods[0]?.pricePerDay ?? "",
        operation: editing ? "edit" : "create",
        periods: created.periods.map((period) => period.maxDays).join(","),
        expiresAt: created.expiration,
      });
      onDone(created);
    });

  const removeOld = () =>
    run(async (review) => {
      // Paid only to list it again, which would be refused. The removal dialog still takes it down.
      await refuseReported(asset);
      const { signal } = gone.current;
      let submitted = false;
      await removeRental({
        provider,
        review,
        account,
        asset: { chainId: asset.chainId, contractAddress: asset.contractAddress, tokenId: asset.tokenId, openRentalId: asset.openRentalId },
        client,
        onSubmitted: (hash) => {
          submitted = true;
          setRemovalHash(hash);
          onSent?.(hash);
        },
        poll: timing?.poll,
        wait: { ...timing?.wait, signal },
      }).catch((e: unknown) => {
        // Gone meanwhile: the page watches what was sent, and tells how it ended.
        if (signal.aborted && submitted) return;
        if (e instanceof TxRevertedError) {
          setRemovalHash(null);
          onReverted?.(e.txHash);
        }
        throw e;
      });
      setStepOneDone(true);
    }, "remove_land_rental");

  const title =
    step === "confirm" ? "Confirm listing" : step === "editConfirm" ? "Edit listing" : listForRentAgain ? "List for rent again" : editing ? "Edit listing" : "List for rent";
  // Between the removal and the signature the LAND isn't listed: it can be left so only once the signature didn't go through.
  const closable = !busy && !(step === "editConfirm" && stepOneDone && !problem && !reported);
  const working =
    step === "authorize"
      ? "Confirm in your wallet…"
      : step === "editConfirm" && !stepOneDone
        ? removalHash
          ? "Waiting for the network to confirm the transaction…"
          : "Confirm in your wallet…"
        : "Sign in your wallet…";
  // Sent, and not known to have taken the listing down: nothing is left to do here.
  const stopped = step === "editConfirm" && removalHash !== null && !stepOneDone;
  const item = <TokenAsset token={{ name: asset.name, category, image: asset.image }} />;
  // Both, when both hold: the report doesn't hide how a removal already sent ended.
  const alert = (
    <>
      {reported ? (
        <Alert tone="error" role="alert">
          {REPORTED_LINE}
        </Alert>
      ) : null}
      {problem ? (
        <Alert tone={problem.tone} role={problem.tone === "error" ? "alert" : "status"}>
          {problem.text}
        </Alert>
      ) : null}
    </>
  );
  const cancel = (
    <DialogButton variant="secondary" onClick={onClose}>
      Cancel
    </DialogButton>
  );

  return (
    <DialogShell
      title={title}
      subject={asset.name}
      testId="shop-land-rental"
      busy={!closable}
      onClose={onClose}
      tall={busy || step === "checking"}
      phase={busy ? "working" : step}
      status={busy ? working : step === "checking" ? "Checking your wallet's authorizations…" : ""}
      returnFocusRef={returnFocusRef}
    >
      {busy ? (
        <ProcessingBody text={working}>
          {removalHash && !stepOneDone ? (
            <DialogLinkButton variant="secondary" href={txHref(asset.chainId, removalHash)} target="_blank" rel="noreferrer">
              View transaction
            </DialogLinkButton>
          ) : null}
        </ProcessingBody>
      ) : step === "checking" ? (
        <LoadingBody />
      ) : step === "authorize" ? (
        <DialogBody>
          {item}
          <Alert tone="info" role="note">
            First authorize the{" "}
            <Button variant="inline" href={addressHref(asset.chainId, landNetwork(asset.chainId).rentals)} target="_blank" rel="noreferrer">
              Rentals
            </Button>{" "}
            contract to move your {assetWord}. It has a network fee, and it&apos;s needed only once.
            When a rental ends, you can claim your {assetWord} back, with a network fee, or list it for rent again for free.
          </Alert>
          {alert}
          <DialogCtas>
            {cancel}
            <DialogButton variant="primary" disabled={reported} onClick={() => void authorize()}>
              Authorize
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : step === "again" ? (
        <DialogBody>
          {item}
          <Alert tone="info" role="note">
            List this {assetWord} for rent again, for free. The last tenant keeps deciding what is on it until it is rented again. To stop that, claim it back, with a network fee.
          </Alert>
          {alert}
          <DialogCtas>
            {cancel}
            <DialogButton variant="primary" disabled={reported} onClick={() => setStep("form")}>
              Continue
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : step === "form" ? (
        <DialogBody>
          {item}
          <form
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault();
              if (!invalid && changed && !reported) setStep(editing ? "editConfirm" : "confirm");
            }}
          >
            <div className={styles.fields}>
              <InputWebCreatorTools
                label={<>Price per day<span className="u-sr-only"> in MANA</span></>}
                inputMode="decimal"
                placeholder={String(RENTAL_MIN_PRICE_MANA)}
                value={price}
                leadingIcon={<ShopManaMark network={manaNetworkOf(asset.chainId)} size={16} tip={false} />}
                error={price !== "" && priceError ? priceError : undefined}
                onChange={(e) => setPrice(e.target.value)}
              />
              <InputWebCreatorTools
                label="Expiration date"
                type="date"
                value={expiry}
                error={expiryInvalid ? "Choose a date after today." : undefined}
                onChange={(e) => setExpiry(e.target.value || dateInputValue(Date.now() + 30 * DAY_MS))}
              />
            </div>
            <fieldset className="shop-land-periods">
              <legend className={rentStyles.legend}>How long can it be rented for? Choose one or more.</legend>
              {PERIOD_OPTIONS.map((p) => (
                <CheckboxLabel
                  key={p}
                  className="shop-land-period"
                  labelPosition="start"
                  label={PERIOD_LABEL[p]}
                  checked={periods.includes(p)}
                  onCheckedChange={(on) => setPeriods((cur) => (on ? [...cur, p].sort((a, b) => daysByPeriod[a] - daysByPeriod[b]) : cur.filter((x) => x !== p)))}
                />
              ))}
            </fieldset>
            <DialogHint>
              2.5% of the price goes to the DAO. {editing ? "Editing the listing removes the previous one first, with a network fee." : "Listing is free. Editing or removing the listing later has a network fee."}
            </DialogHint>
            {alert}
            <DialogCtas stack={editing}>
              {editing && onRemove ? (
                <DialogButton variant="secondary" onClick={onRemove}>
                  Remove listing
                </DialogButton>
              ) : (
                cancel
              )}
              <DialogButton variant="primary" type="submit" disabled={invalid || !changed || reported}>
                {editing ? "Update listing" : "Continue"}
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : step === "confirm" && periodsForListing ? (
        <DialogBody>
          {item}
          <SummaryRows
            rows={[
              { label: "Price per day", value: <Mana wei={periodsForListing[0]!.pricePerDay} /> },
              { label: "Periods", value: periods.map((p) => PERIOD_LABEL[p]).join(", ") },
              { label: "Listed until", value: formatDate(expiryMs) },
            ]}
          />
          <DialogHint>Listing is free. Editing or removing the listing later has a network fee.</DialogHint>
          {alert}
          <DialogCtas>
            <DialogButton variant="secondary" onClick={() => back()}>
              Back
            </DialogButton>
            <DialogButton variant="primary" disabled={reported} onClick={() => void sign()}>
              Confirm
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : stopped ? (
        <DialogBody>
          {item}
          {alert}
          <DialogCtas stack>
            <DialogLinkButton variant="secondary" href={txHref(asset.chainId, removalHash)} target="_blank" rel="noreferrer">
              View transaction
            </DialogLinkButton>
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      ) : step === "editConfirm" ? (
        <DialogBody>
          {item}
          <Alert tone="info" role="note">{stepOneDone ? "The previous listing is removed. Sign the new one to finish." : "To change it, you first remove the previous listing and then sign the new one."}</Alert>
          <SummaryRows
            rows={[
              { label: "1. Remove", value: stepOneDone ? "Done" : "Network fee" },
              { label: "2. Sign", value: "Free" },
            ]}
          />
          {alert}
          <DialogCtas stack>
            {!stepOneDone ? (
              <DialogButton variant="secondary" onClick={() => back()}>
                Back
              </DialogButton>
            ) : closable ? (
              <DialogButton variant="secondary" onClick={onClose}>
                Close
              </DialogButton>
            ) : null}
            {stepOneDone ? (
              <DialogButton variant="primary" disabled={reported} onClick={() => void sign()}>
                Sign message
              </DialogButton>
            ) : (
              <DialogButton variant="primary" disabled={reported} onClick={() => void removeOld()}>
                Confirm transaction
              </DialogButton>
            )}
          </DialogCtas>
        </DialogBody>
      ) : null}
    </DialogShell>
  );
}
