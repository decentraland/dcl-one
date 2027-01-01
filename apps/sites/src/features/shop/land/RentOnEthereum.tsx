// An email account's LAND or Estate put up for rent on Ethereum, from its own address: the price a day, the periods and the
// date, then the Rentals contract's permission over its LAND when it is missing (AllowMarketplace, with a fee), then the
// listing, which costs nothing to sign. The in-app wallet asks nobody, so the review here is the only one. A LAND the
// contract still holds from an ended rental needs no permission. An open listing is removed first (EthereumRentalAction):
// another price is another listing.
import { Alert, Button, CheckboxLabel, GeneralVerified, InputWebCreatorTools, ShopAuthorizeSteps, ShopManaMark, ShopManaText } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { Hex } from "viem";

import { fetchNftResult, landData } from "@shop/land/api";
import { landNetwork } from "@shop/land/contracts";
import { daysByPeriod, isRentalOpen, PERIOD_LABEL, PERIOD_OPTIONS, RENTAL_MIN_PRICE_MANA, type PeriodOption } from "@shop/land/rentalTerms";
import { reportedText } from "@shop/checkout/lib/errors";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { RENTAL_COST_CEILING } from "@shop/market/lib/rentalIntent";
import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { isShopApiError } from "@shop/api/client";
import type { ShopClient } from "@shop/api/shop";
import { sameAddress } from "@shop/model/address";

import { formatMana, typedManaProblem, type ManaWei } from "@shop/model/money";
import { assertReviewLive, liveWhile, ReviewEndedError } from "@shop/model/review";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { DialogBody, DialogButton, DialogCtas, DialogShell, DialogWarning, ErrorBody, PendingBody, ProcessingBody, useLeaveHold } from "../checkout/components/CheckoutDialog";
import { AllowMarketplace } from "../market/components/AllowMarketplace";
import { formatDate, ManaAmount, manaNetworkOf, useShopProvider } from "../market/components/kit";
import { tomorrow } from "../market/components/OfferDialog";
import { BlockedBody, DialogHint, TokenAsset, TokenDoneBody, useSignerBlock, type Block } from "../market/components/tokenDialog";
import { useTradesAfterSignIn, useTradesOnEthereum } from "../market/emailTrading";
import { ethereumWalletNow, holdWallet } from "../market/ethereum/capability";
import { headBlock } from "../market/ethereum/chain";
import { REPORTED_LINE } from "../detail/reportedToken";
import { SendRefusedError } from "../market/ethereum/sender";
import { rentedAssetAt } from "../market/ethereum/venue";
import { refuseReported } from "../market/lib/reported";
import { readContract } from "../market/lib/rpc";
import { hasApproval } from "../market/lib/trades";
import { dateAfterToday, dateInputMs, dateInputValue } from "../market/pages/tokenActionUi";
import { listingRefused } from "../seller/lib/import";
import { dateAhead, emailTradingNow } from "../seller/lib/resaleAuthority";
import styles from "../seller/pages/TokenSell.module.css";
import rentStyles from "./RentOnEthereum.module.css";
import { listingPeriods, postRental, readRentalNonces, signRental } from "./rentals";

const DAY = 86_400_000;
const DEFAULT_EXPIRATION_DAYS = 30;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Stage = { kind: "form" | "allow" | "review" | "unknown" | "done" } | { kind: "working"; text: string } | { kind: "error"; message: string };

/** What the listing rests on isn't as it was reviewed: nothing was signed. */
class RentalStoppedError extends Error {}

const NOTHING = "Nothing was listed.";
const DATE_PASSED = "The expiration date has already passed.";
const NOT_NOW = "Listing LAND for rent from this account isn't available right now.";
const NO_PARCELS = "This Estate has no parcels, so there is no land to rent.";
const ALREADY = "It already has a rental listing, or it's rented.";

const alreadyListed = (error: unknown) => isShopApiError(error) && error.status === 409;

/** Why nothing was listed. `sent`: the signed listing had been handed to the Shop, which refused it. */
function whyNot(error: unknown, sent: boolean): string {
  if (error instanceof RentalStoppedError) return `${error.message} ${NOTHING}`;
  const reported = reportedText(error);
  if (reported) return `${reported} ${NOTHING}`;
  if (sent) return `${alreadyListed(error) ? ALREADY : "The Shop didn't accept the listing."} ${NOTHING}`;
  if (error instanceof SendRefusedError && error.reason === "capability") return `Your sign-in changed, or listing from this account isn't available right now. ${NOTHING}`;
  return `Try again in a moment. ${NOTHING}`;
}

export type RentOnEthereumProps = {
  asset: { chainId: number; contractAddress: string; tokenId: string; name: string; image: string; category: "parcel" | "estate" };
  /** An Estate with no parcels: there is nothing to rent. */
  empty: boolean;
  /** The Rentals contract still holds it, from a rental that ended. */
  held: boolean;
  /** Reported as stolen: it can't be listed. */
  reported?: boolean;
  client?: ShopClient;
  onClose(listed: boolean): void;
  now?: () => number;
};

export default function RentOnEthereum(props: RentOnEthereumProps) {
  return createPortal(<Rent {...props} />, document.body);
}

function Rent({ asset, empty, held, reported = false, client, onClose, now = () => Date.now() }: RentOnEthereumProps) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const [lessor] = useState(account);
  const capable = useTradesOnEthereum(asset);
  const provider = useShopProvider({ managed: true });
  const signsInFirst = useTradesAfterSignIn(asset);
  const signerBlock = useSignerBlock({ what: "Listing LAND for rent", managed: true, sendsOn: null });
  const [price, setPrice] = useState("");
  const [periods, setPeriods] = useState<readonly PeriodOption[]>([]);
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_EXPIRATION_DAYS * DAY));
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  // This dialog asked for the permission first, so the listing is the second step.
  const [authorized, setAuthorized] = useState(false);
  const moved = !lessor || !sameAddress(account, lessor);
  const attempts = useReviewAttempts(moved || reported);
  const busy = stage.kind === "working";
  useLeaveHold(busy);

  const { contractAddress, tokenId, name } = asset;
  const chainId = asset.chainId as EthereumChainId;
  const collection = contractAddress.toLowerCase();
  const rentals = landNetwork(chainId).rentals;
  const network = manaNetworkOf(chainId);
  const named = <strong>{name}</strong>;
  const word = asset.category === "estate" ? "Estate" : "parcel";
  const approvalKey = ["rentals-approval", chainId, collection, lessor?.toLowerCase()];
  const allowed = () => hasApproval({ contractAddress, chainId, owner: lessor!, operator: rentals });
  const approval = useQuery({ queryKey: approvalKey, queryFn: allowed, enabled: !!lessor && capable && !held, retry: false, staleTime: 0 });
  const allow = useMemo(
    () => ({
      purchase: {
        kind: "action" as const,
        chainId,
        action: { name: "allowRentals" as const, args: { owner: (lessor ?? "").toLowerCase(), collection } },
        token: { contractAddress, tokenId },
        item: { name, kind: asset.category === "estate" ? "Estate" : "LAND", image: asset.image || undefined },
      },
    }),
    [chainId, lessor, collection, contractAddress, tokenId, name, asset.category, asset.image],
  );

  const terms = useMemo(() => {
    if (!price.trim()) return { listed: null, problem: undefined };
    try {
      // The price's own problem shows before any period is chosen.
      const listed = listingPeriods(price, periods.length > 0 ? periods : [PERIOD_OPTIONS[0]!]);
      if (periods.length === 0) return { listed: null, problem: undefined };
      const longest = periods.at(-1)!;
      // The most the account can sign for: said before the permission is paid.
      if (BigInt(listed[0]!.pricePerDay) * BigInt(daysByPeriod[longest]) > RENTAL_COST_CEILING)
        return { listed: null, problem: `Enter ${(RENTAL_COST_CEILING / BigInt(daysByPeriod[longest]) / 10n ** 18n).toLocaleString("en-US")} MANA or less to offer ${PERIOD_LABEL[longest]}.` };
      return { listed, problem: undefined };
    } catch (error) {
      return { listed: null, problem: typedManaProblem(price) ?? (error as Error).message };
    }
  }, [price, periods]);
  const expiresAtMs = dateInputMs(expiresAt);
  const dateOpen = () => Number.isFinite(expiresAtMs) && dateAhead(expiresAtMs, now());
  const invalidDate = !dateAfterToday(expiresAt, now());
  const ready = terms.listed !== null && !invalidDate && (held || approval.data !== undefined);
  const editing = stage.kind === "form" || stage.kind === "allow" || stage.kind === "review";
  const block: Block | null = moved
    ? { text: <>This account isn&apos;t the one that was listing {named}. Open it again.</> }
    : reported
      ? { text: REPORTED_LINE }
      : !capable
        ? (signsInFirst && signerBlock) || { text: NOT_NOW }
        : empty
          ? { text: NO_PARCELS }
          : null;

  /** The LAND as the chain has it now: this account's to rent out, with nothing of it open. Answers the indexes to sign at. */
  async function look(self: string): Promise<{ nonces: [string, string, string]; mayMove: boolean }> {
    if (!isEthereumChain(chainId)) throw new RentalStoppedError(NOT_NOW);
    const token = { contract: contractAddress, tokenId: BigInt(tokenId), lessor: self };
    const [live, onChain, nonces] = await Promise.all([
      fetchNftResult(contractAddress, tokenId, { client: client ?? shopClient() }),
      rentedAssetAt(token, chainId, await headBlock(chainId), pause),
      readRentalNonces(rpcReader(chainId), asset, self),
    ]);
    if (!live) throw new Error("The LAND couldn't be read.");
    const land = landData(live);
    if (land.kind === "estate" && land.size === 0) throw new RentalStoppedError(NO_PARCELS);
    if (isRentalOpen(live.rental)) throw new RentalStoppedError(ALREADY);
    if (BigInt(nonces[2]) !== onChain.index) throw new RentalStoppedError("Its rental listings just changed. Try again in a moment.");
    let mayMove = true;
    if (onChain.lessor !== null) {
      if (onChain.lessor !== self.toLowerCase()) throw new RentalStoppedError("This isn't in your account anymore.");
      if (onChain.until >= onChain.time) throw new RentalStoppedError(ALREADY);
    } else {
      const [owner, may] = await Promise.all([
        readContract({ chainId, address: contractAddress as Hex, abi: ERC721_ABI, functionName: "ownerOf", args: [token.tokenId] }) as Promise<string>,
        allowed(),
      ]);
      if (!sameAddress(owner, self)) throw new RentalStoppedError("This isn't in your account anymore.");
      mayMove = may;
      qc.setQueryData(approvalKey, may);
    }
    if (!dateOpen()) throw new RentalStoppedError(DATE_PASSED);
    return { nonces, mayMove };
  }

  async function check(self: string): Promise<[string, string, string]> {
    const { nonces, mayMove } = await look(self);
    if (!mayMove) throw new RentalStoppedError("The Rentals contract isn't authorized to move your LAND yet. Try again to authorize it.");
    return nonces;
  }

  /** As the permission is confirmed: a LAND that can't be listed anymore says why, and nothing is paid for it. */
  async function stillNeeded(): Promise<boolean> {
    try {
      const { mayMove } = await look(lessor!);
      if (!mayMove) await refuseReported(asset);
      // After every read: the chosen day can start during any of them. On the chosen day the form takes a later date: back to it before the permission's fee is paid.
      if (!dateAfterToday(expiresAt, now())) {
        setStage({ kind: "form" });
        return false;
      }
      if (!mayMove) return true;
      setAuthorized(true);
      setStage({ kind: "review" });
      return false;
    } catch (error) {
      setStage({ kind: "error", message: whyNot(error, false) });
      return false;
    }
  }

  async function list() {
    const listed = terms.listed;
    if (stage.kind === "review" && !dateAfterToday(expiresAt, now())) return setStage({ kind: "form" });
    if (!provider || !lessor || !ready || !listed || busy || block) return;
    // Held to its date and to the switch from here to when it is handed to the Shop, as the page reads them then.
    const review = liveWhile(attempts.begin(), () => dateOpen() && emailTradingNow());
    // The wallet the account confirms with, read on the press: the listing is signed by it or not at all.
    const wallet = ethereumWalletNow(lessor);
    let sent = false;
    setStage({ kind: "working", text: "Checking your LAND…" });
    try {
      const nonces = await check(lessor);
      assertReviewLive(review);
      setStage({ kind: "working", text: "Signing the listing…" });
      const confirmed = confirmIntent({
        kind: "rentalListing",
        account: lessor,
        chainId,
        contract: contractAddress,
        tokenId: BigInt(tokenId),
        pricePerDay: BigInt(listed[0]!.pricePerDay),
        days: listed.map((period) => period.maxDays),
        expiresAtMs,
        indexes: [BigInt(nonces[0]), BigInt(nonces[1]), BigInt(nonces[2])],
      });
      holdWallet(confirmed, wallet);
      const creation = await signRental({ provider: intentProvider(provider, confirmed, () => review.live()), account: lessor, asset, periods: listed, expiresAt: expiresAtMs, nonces, review });
      setStage({ kind: "working", text: "Publishing your listing…" });
      sent = true;
      await postRental(creation, { client, review });
      setStage({ kind: "done" });
    } catch (error) {
      if (sent && !listingRefused(error) && !alreadyListed(error)) return setStage({ kind: "unknown" });
      if (error instanceof ReviewEndedError) {
        const why = !dateOpen() ? DATE_PASSED : !emailTradingNow() ? NOT_NOW : null;
        return setStage(why ? { kind: "error", message: `${why} ${NOTHING}` } : { kind: "form" });
      }
      setStage({ kind: "error", message: whyNot(error, sent) });
    }
  }

  // Once asked for, a permission on its way stays on screen whatever stops the next one.
  if (stage.kind === "allow")
    return (
      <AllowMarketplace
        token={asset}
        reviewed={allow}
        title="List for rent"
        blocked={
          block && (
            <DialogShell title="List for rent" subject={name} testId="shop-rent-out" busy={false} onClose={() => onClose(false)} phase="form" status="">
              <BlockedBody asset={<TokenAsset token={asset} />} block={block} onClose={() => onClose(false)} testId="shop-rent-out-blocked" />
            </DialogShell>
          )
        }
        onBack={() => setStage({ kind: "form" })}
        beforeAllow={stillNeeded}
        holds={() => dateAfterToday(expiresAt, now())}
        onAllowed={() => {
          qc.setQueryData(approvalKey, true);
          setAuthorized(true);
          setStage({ kind: "review" });
        }}
        onClose={() => onClose(false)}
      />
    );

  const blocked = editing && block !== null;
  const close = () => onClose(stage.kind === "done");
  const title = blocked ? "List for rent" : stage.kind === "done" ? "Listed for rent!" : stage.kind === "error" ? "Oops! Something went wrong" : stage.kind === "unknown" ? "Check your listing" : stage.kind === "review" && !authorized ? "Check the price" : "List for rent";
  return (
    <DialogShell
      title={title}
      titleIcon={stage.kind === "done" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      testId="shop-rent-out"
      busy={busy}
      onClose={close}
      tall={busy}
      titled={stage.kind === "review" && !blocked && authorized}
      phase={stage.kind}
      status={stage.kind === "working" ? stage.text : stage.kind === "done" ? `${name} is listed for rent.` : stage.kind === "unknown" ? "We couldn't tell how it ended." : ""}
    >
      {blocked ? <BlockedBody asset={<TokenAsset token={asset} />} block={block} onClose={close} testId="shop-rent-out-blocked" /> : null}

      {stage.kind === "form" && !blocked ? (
        <DialogBody>
          <TokenAsset token={asset} />
          {approval.isError ? (
            <Alert tone="error" control={<Button size="sm" variant="secondary" onClick={() => void approval.refetch()}>Try again</Button>}>
              We couldn&apos;t check if the Rentals contract is authorized, so it can&apos;t be listed yet.
            </Alert>
          ) : null}
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (ready) setStage({ kind: held || approval.data ? "review" : "allow" });
            }}
          >
            <div className={styles.fields}>
              <InputWebCreatorTools
                label={<>Price per day<span className="u-sr-only"> in MANA</span></>}
                inputMode="decimal"
                placeholder={String(RENTAL_MIN_PRICE_MANA)}
                value={price}
                leadingIcon={<ShopManaMark network={network} size={16} tip={false} />}
                error={terms.problem}
                onChange={(event) => setPrice(event.target.value)}
              />
              <InputWebCreatorTools
                label="Expiration date"
                type="date"
                value={expiresAt}
                min={dateInputValue(tomorrow(now()))}
                error={expiresAt === "" ? "Choose an expiration date." : invalidDate ? "Choose a date after today." : undefined}
                onChange={(event) => setExpiresAt(event.target.value)}
              />
            </div>
            <fieldset className="shop-land-periods">
              <legend className={rentStyles.legend}>How long can it be rented for? Choose one or more.</legend>
              {PERIOD_OPTIONS.map((period) => (
                <CheckboxLabel
                  key={period}
                  className="shop-land-period"
                  labelPosition="start"
                  label={PERIOD_LABEL[period]}
                  checked={periods.includes(period)}
                  onCheckedChange={(on) => setPeriods((chosen) => PERIOD_OPTIONS.filter((p) => (p === period ? on : chosen.includes(p))))}
                />
              ))}
            </fieldset>
            <Alert tone="info" role="note">
              Renters pay for all the days at once, in <ShopManaText network={network} /> on Ethereum. {held || approval.data ? "Listing is free. " : approval.data === false ? "You first authorize the Rentals contract to transfer your LAND, which has a network fee. Listing it is free. " : ""}Removing the listing before its date has a network fee.
            </Alert>
            <DialogCtas>
              <DialogButton variant="secondary" onClick={close}>
                Cancel
              </DialogButton>
              <DialogButton variant="primary" type="submit" disabled={!ready}>
                Continue
              </DialogButton>
            </DialogCtas>
          </form>
        </DialogBody>
      ) : null}

      {stage.kind === "review" && !blocked && authorized && terms.listed ? (
        <ShopAuthorizeSteps
          label="The rental's steps"
          action="Sign"
          settingsHref={null}
          at="action"
          title="Sign your listing"
          lead={<>Authorized. Sign to list {named} for rent at <ShopManaText network={network} amount={formatMana(BigInt(terms.listed[0]!.pricePerDay) as ManaWei, { group: true })} /> per day until {formatDate(expiresAtMs)}.</>}
          unless="sign this listing"
        />
      ) : null}
      {stage.kind === "review" && !blocked && terms.listed ? (
        <DialogBody testId="shop-rent-out-confirm">
          {/* As the second step, the price and the date are in the line over it. */}
          {authorized ? null : (
            <>
              <TokenAsset token={asset} />
              <dl className={styles.terms}>
                <div>
                  <dt className={styles.label}>Price per day</dt>
                  <dd className={styles.price} data-testid="shop-rent-out-price">
                    <ManaAmount wei={BigInt(terms.listed[0]!.pricePerDay) as ManaWei} network={network} valueClassName={styles.priceValue} />
                  </dd>
                </div>
                <div>
                  <dt className={styles.label}>Listed until</dt>
                  <dd className={styles.until} data-testid="shop-rent-out-until">
                    {formatDate(expiresAtMs)}
                  </dd>
                </div>
              </dl>
            </>
          )}
          <DialogHint testId="shop-rent-out-days">It can be rented for {inWords(periods.map((period) => PERIOD_LABEL[period]))}, as the renter chooses.</DialogHint>
          <DialogWarning testId="shop-rent-out-warning">
            Anyone can rent it at this price. Until the rental ends, the renter decides what is on your {word}, and you can&apos;t sell or transfer it.
          </DialogWarning>
          {/* The step before said it of all of them. */}
          {authorized ? null : (
            <DialogHint testId="shop-rent-out-older">
              An older rental listing of this {word} that you never removed and that hasn&apos;t expired can still be rented at its own price.
            </DialogHint>
          )}
          <DialogHint>2.5% of the price goes to the DAO. Claiming your {word} back after a rental has a network fee.</DialogHint>
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={() => setStage({ kind: "form" })}>
              Back
            </DialogButton>
            <DialogButton variant="primary" onClick={() => void list()} disabled={!ready && !invalidDate}>
              List for rent
            </DialogButton>
          </DialogCtas>
          <DialogHint>Confirming here signs it from your email account, with no network fee.</DialogHint>
        </DialogBody>
      ) : null}

      {stage.kind === "working" ? <ProcessingBody text={stage.text} /> : null}

      {stage.kind === "unknown" ? (
        <PendingBody testId="shop-rent-out-unknown" text={<>You signed the rental listing of {named}, and we couldn&apos;t tell whether it was published. Reload this page in a few minutes, and check whether it&apos;s listed before you list it again.</>}>
          <DialogCtas>
            <DialogButton variant="primary" onClick={close}>
              Close
            </DialogButton>
          </DialogCtas>
        </PendingBody>
      ) : null}

      {stage.kind === "error" ? <ErrorBody headline="We couldn't list it." message={stage.message} onClose={close} onRetry={() => setStage({ kind: "form" })} /> : null}

      {stage.kind === "done" ? (
        <TokenDoneBody testId="shop-rent-out-done" text={<>{named} is listed for rent. You can remove the listing from this page while nobody has rented it.</>}>
          <DialogCtas>
            <DialogButton variant="primary" onClick={close}>
              Done
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      ) : null}
    </DialogShell>
  );
}

/** "1 day, 7 days or 30 days". */
const inWords = (items: readonly string[]): string => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);
