// from: marketplace@f3956826:webapp/src/components/AssetPage/SaleRentActionBox/{SaleRentActionBox,
// PeriodsDropdown/PeriodsDropdown}.tsx, webapp/src/components/Modals/{ConfirmRentModal/ConfirmRentModal,
// RentConfirmedModal/RentConfirmedModal,RentConfirmedModal/CTA/CTA}.tsx, webapp/src/modules/rental/sagas.ts
// (ACCEPT_RENTAL_LISTING)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";

import { Button, CheckboxLabel, InputWebCreatorTools, Radio, ShopManaText, Spinner } from "@dcl/one-ui";
import type { ShopClient } from "@shop/api/shop";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { tokenAsset } from "@shop/model/asset";
import { evmAddress, sameAddress } from "@shop/model/address";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { CLEARING_FIRST } from "@shop/market/lib/allowance";
import { parseManaWei, parseTypedMana, typedManaProblem, type ManaWei } from "@shop/model/money";
import type { PurchaseOffer } from "@shop/model/purchase";
import { present, restrictions } from "@shop/payment/rule";
import { presentPayment, presentUnpriced } from "@shop/payment/present";
import { optionStateText } from "@shop/payment/copy";
import { BackLink, LandTokenDetails, LandTokenHighlights, LandTokenMap } from "../detail/components/LandBranch";
import { fetchNftResult, indexOutage, landData, type NftResult } from "@shop/land/api";
import { landCategoryOf, landNetwork } from "@shop/land/contracts";
import { erc20Abi, readContract, rpcReader, TxRevertedError, txHref, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useTxWatch, type TxLook } from "../market/components/useTxWatch";
import { lookAtApproval, lookAtClearing } from "../market/purchase/lookAtPurchase";
import { RELOAD_IF_CANCELLED } from "../market/lib/tx";
import { manaNetworkOf, useShopAccountKind } from "../market/components/kit";
import { reportShopFailure, type ShopAccountKind } from "../market/lib/failureReport";
import { nonceKnown } from "@shop/market/lib/sent";
import { Mana, shortDateText } from "./format";
import { CREATOR_HUB_HREF } from "./ManageAsset";
import {
  DAY_MS,
  isOwnedBy,
  hasRentalEnded,
  isRentalExecuted,
  isRentalOpen,
  pricePerRent,
  rentalEndDate,
  type RentalListing,
} from "@shop/land/rentalTerms";
import { acceptRentalListing, lookAtRental, NOT_TAKEN, RentalUnavailableError, rentalsCanTake, type RentalTxStage } from "./rentals";
import { fetchTiles, type TilesResult } from "./tiles";
import { REVERTED, txOutcome, type TxOutcome } from "./txText";
import { useLandWallet } from "./useLandWallet";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { keptRent } from "../market/ethereum/persisted";
import type { EthereumPurchaseEnv } from "../market/ethereum/useEthereumPurchase";
import { EthereumRent, type EthereumRentProps } from "./EthereumRent";
import { useResource } from "./useResource";
import "./land.css";


export function rentalOffer(rental: RentalListing, periodIndex: number | null, session: Parameters<typeof present>[1], now: number = Date.now()): PurchaseOffer {
  const asset = tokenAsset(rental.chainId, evmAddress(rental.contractAddress), rental.tokenId);
  const eligibility = present(restrictions("rental", "secondary", rental.chainId, false), session, rental.chainId);
  const period = periodIndex === null ? null : rental.periods[periodIndex];
  const total = period ? parseManaWei(pricePerRent(period)) : null;
  const venue = evmAddress(landNetwork(rental.chainId).rentals);
  return {
    asset,
    kind: "rental",
    sale: "secondary",
    bundle: false,
    eligibility,
    // No quote for a total no contract can take, which a listing posted elsewhere may carry: it can't be rented.
    quotes: total === null ? [] : [{ method: "mana", amount: total }],
    unavailable: [],
    settlement: [{ method: "mana", key: { method: "mana", chainId: rental.chainId, contract: venue, call: { kind: "one", asset } } }],
    available: null,
    quotedAt: now,
  };
}

export type RentPageProps = {
  client?: ShopClient;
  loadTiles?: (signal: AbortSignal) => Promise<TilesResult>;
  reader?: ChainReader;
  contractAddress?: string;
  tokenId?: string;
  now?: () => number;
  timing?: { poll?: { retries?: number; delayMs?: number }; wait?: { pollMs?: number; timeoutMs?: number }; watchMs?: number };
  /** The Ethereum store's records, chain and clock, for an email account's rent: the site's unless a test gives its own. */
  ethereumEnv?: EthereumPurchaseEnv;
};

type Phase =
  /** `account`: whose `note` it is, when it is about a transaction that account sent. */
  | { kind: "select"; note?: string; refused?: string; account?: string }
  | { kind: "confirm" }
  | { kind: "renting"; account: string; stage: RentalTxStage; txHash: string | null }
  /**
   * `account`: who rented it, the only account it is shown to. `txUrl`: an email account's rent, whose transaction the
   * Ethereum store names by its link; `days`: the days it took, and `since`: when it was sent (epoch ms), if known.
   */
  | { kind: "done"; account: string; rental: RentalListing | null; txHash: string | null; txUrl?: string | null; days?: number | null; since?: number | null }
  /**
   * Sent and still confirming, with how to look at it: the rental, when that is what it is, or the MANA approval or clearing
   * before it. `days` and `since`: the period sent and when, for a rental; `sentAs`: the kind of account that sent it.
   */
  | {
      kind: "pending";
      account: string;
      txHash: string;
      rented: RentalListing | null;
      days: number;
      since: number | null;
      sentAs: ShopAccountKind;
      clears: boolean;
      look: () => Promise<TxLook>;
      error: unknown;
    }
  | { kind: "outcome"; account: string; outcome: Exclude<TxOutcome, { kind: "pending" }>; txHash: string | null };

/** What was sent and is still confirming, while the page keeps looking at it. */
const RENTAL_STILL_PENDING = "Your rental was sent, and the network hasn't confirmed it yet. We'll keep checking here. You can also leave: it goes on either way.";
const RENT_APPROVAL_STILL_PENDING = "Your MANA approval is still confirming, so nothing was rented yet. We'll keep checking here, and you can finish your rental once it confirms.";
const RENT_APPROVAL_CONFIRMED = "Your MANA approval confirmed. Press Rent to finish your rental.";
const RENTAL_DROPPED = "Your rental was cancelled or replaced in your wallet. Nothing was rented.";
const RENT_APPROVAL_DROPPED = "Your MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one.";
const RENT_ALLOWANCE_CLEARED = "Your earlier MANA authorization was cleared. Press Rent to finish your rental: your wallet will ask for the new one first.";

const STAGE_TEXT: Record<RentalTxStage, string> = {
  checking: "Checking your MANA allowance…",
  clearing: CLEARING_FIRST,
  "awaiting-approval": "Approve MANA for the Rentals contract in your wallet.",
  approving: "Waiting for the MANA approval to confirm…",
  "awaiting-confirmation": "Confirm the rental in your wallet.",
  confirming: "Waiting for the network to confirm the rental…",
  indexing: "Confirmed. Updating the listing…",
};

export default function RentPage(props: RentPageProps) {
  const params = useParams();
  // The tenant's confirmation of a rental (`@shop/model/review`): begun on Confirm, ended on cancel and when the page goes.
  const rentAttempts = useReviewAttempts();
  const accountKind = useShopAccountKind();
  const location = useLocation();
  const contractAddress = (props.contractAddress ?? params.contractAddress ?? "").toLowerCase();
  const tokenId = props.tokenId ?? params.tokenId ?? "";
  const wallet = useLandWallet();
  const land = useMemo(() => landCategoryOf(contractAddress), [contractAddress]);
  const asset = useResource((signal) => fetchNftResult(contractAddress, tokenId, { client: props.client ?? shopClient(), signal }), [contractAddress, tokenId, props.client, wallet.revision]);
  const tiles = useResource<TilesResult>(land ? (signal) => (props.loadTiles ? props.loadTiles(signal) : fetchTiles({ signal })) : null, [!!land]);
  const [pickedPeriod, setPeriodIndex] = useState<number | null>(() => {
    const raw = new URLSearchParams(location.search).get("period");
    const n = raw === null || raw === "" ? NaN : Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  });
  const [phase, setPhase] = useState<Phase>({ kind: "select" });
  // An email account that can send on Ethereum rents from its own address (`EthereumRent`), with no wallet to ask for.
  const byEmail = useSendsOnEthereum(land ? { chainId: land.network.chainId, contractAddress } : null) && wallet.session.kind === "web2";
  // The rent its dialog is open on, with the account it was opened for: another account signing in closes it, as a
  // purchase's dialog closes, so what the first one chose (its operator first) never goes in the other's name.
  const [rentingFor, setRentingFor] = useState<{ rent: EthereumRentProps["rent"]; account: string } | null>(null);
  const renting = rentingFor && rentingFor.account === wallet.account ? rentingFor.rent : null;
  const setRenting = (rent: EthereumRentProps["rent"] | null) => setRentingFor(rent && wallet.account ? { rent, account: wallet.account } : null);
  // Closes the dialog `opened` was, and no other: a callback that comes late (a Dismiss that waited for another tab, while
  // another account or another rent took the dialog's place) leaves the one on screen open.
  const endRent = (opened: NonNullable<typeof rentingFor>) => setRentingFor((current) => (current === opened ? null : current));
  // A rent this browser sent and hasn't seen end: the page opens its dialog on it, with the LAND it has read, once each time
  // an account signs in. So an account that signs out or switches and comes back finds that rent open again, as on a reload,
  // and never the dialog it left.
  const resumedFor = useRef<string | null>(null);
  useEffect(() => {
    if (resumedFor.current !== wallet.account) resumedFor.current = null;
    if (!byEmail || !wallet.account || resumedFor.current !== null || !land || !asset.data) return;
    resumedFor.current = wallet.account;
    const kept = keptRent(wallet.account, { chainId: land.network.chainId, contractAddress, tokenId }, rentItem(asset.data), props.ethereumEnv?.records);
    setRentingFor(kept ? { rent: kept, account: wallet.account } : null);
  }, [byEmail, wallet.account, land, asset.data, contractAddress, tokenId, props.ethereumEnv]);
  const now = (props.now ?? Date.now)();
  const tokenHref = `/shop/token/${contractAddress}/${tokenId}`;

  const result = asset.data;
  const rental = result?.rental ?? null;
  const periodIndex = rental && pickedPeriod !== null && pickedPeriod < rental.periods.length ? pickedPeriod : null;
  const chainId = result?.nft.chainId ?? land?.network.chainId ?? 1;

  const seenPeriods = useRef<string | null>(null);
  const seenRevision = useRef(wallet.revision);
  const [revalidation, setRevalidation] = useState<"checking" | "changed" | null>(null);
  useEffect(() => {
    if (wallet.revision !== seenRevision.current) {
      seenRevision.current = wallet.revision;
      setRevalidation("checking");
      setPhase((p) => (p.kind === "confirm" ? { kind: "select" } : p));
    }
  }, [wallet.revision]);
  useEffect(() => {
    const key = rental ? JSON.stringify([rental.status, rental.periods, rental.nonces]) : null;
    if (asset.status === "ready") {
      if (revalidation === "checking") setRevalidation(seenPeriods.current === null || seenPeriods.current === key ? null : "changed");
      seenPeriods.current = key;
    } else if (asset.status === "error" && revalidation === "checking") {
      setRevalidation(null);
    }
  }, [asset.status, rental, revalidation]);

  const reader = useMemo(() => props.reader ?? (land ? rpcReader(chainId) : null), [props.reader, land, chainId]);
  const balance = useResource<bigint | null>(
    wallet.session.kind === "web3" && wallet.account && reader && land
      ? (signal) => readContract<bigint>(reader, landNetwork(chainId).mana, erc20Abi, "balanceOf", [wallet.account], signal)
      : null,
    [wallet.account, wallet.session.kind, chainId, reader],
    undefined,
    // Only this account's balance on this chain is shown or counted: another's, read before a switch, never stands in.
    wallet.account ? `${wallet.account.toLowerCase()}@${chainId}` : null,
  );
  // Unread, it doesn't hold the page: a rental reads it again before the wallet is asked anything.
  const taken = useResource<{ id: string; can: boolean }>(
    reader && rental && isRentalOpen(rental) ? async (signal) => ({ id: rental.id, can: await rentalsCanTake(reader, rental, signal) }) : null,
    [reader, rental?.id, wallet.revision],
  );
  const pending = phase.kind === "pending" ? phase : null;
  useTxWatch(
    pending && pending.txHash,
    () => pending!.look(),
    (end) => {
      if (!pending) return;
      const { account, rented, txHash, clears, days, since, sentAs } = pending;
      // Reported only now that it ended without confirming: a reverted one as such, a dropped one as it was sent, pending.
      // As the account that sent it, whichever is signed in now.
      if (end !== "confirmed") void reportShopFailure({ flow: "rent_land", error: end === "reverted" ? new TxRevertedError(txHash) : pending.error, chainId, account: sentAs });
      if (end === "dropped") setPhase({ kind: "outcome", account, outcome: { kind: "failed", text: rented ? RENTAL_DROPPED : RENT_APPROVAL_DROPPED, retry: true }, txHash: null });
      else if (end === "reverted") setPhase({ kind: "outcome", account, outcome: REVERTED, txHash: rented ? txHash : null });
      else if (rented) {
        // Read again, so the end shown is the rental's own once the index has it.
        asset.reload();
        setPhase({ kind: "done", account, rental: rented, txHash, days, since });
      }
      else {
        // The rental itself is the tenant's to confirm again: the LAND may have changed while the approval confirmed.
        taken.reload();
        setPhase({ kind: "select", account, note: clears ? RENT_ALLOWANCE_CLEARED : RENT_APPROVAL_CONFIRMED });
      }
    },
    props.timing?.watchMs,
  );

  if (asset.status === "loading" && !result) {
    return (
      <div className="shop-land-page" aria-busy="true">
        <p role="status">Loading…</p>
      </div>
    );
  }
  if (asset.status === "error" && !result) {
    const outage = indexOutage(asset.error);
    return (
      <div className="shop-land-page">
        <div className={`shop-land-note ${outage ? "shop-land-note--warn" : "shop-land-note--error"}`} role="alert">
          <p>{outage ? `This LAND cannot be shown right now: ${outage.message}` : "This LAND could not be loaded."}</p>
          <Button size="sm" variant="secondary" onClick={asset.reload}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  if (!result || !land) {
    return (
      <div className="shop-land-page">
        <p className="shop-land-page__sub">{result ? "Only LAND and estates can be rented." : "Not found…"}</p>
      </div>
    );
  }

  const d = landData(result);
  const back = <BackLink to={tokenHref} />;

  // What an account started (its rent on its way, how it ended, a note about it, the LAND rented) is shown to that account
  // only: another signed in sees the page, and any rent of its own the page opens, as on a reload. The watch above keeps
  // following the first one's transaction, which that account finds when it comes back, until the other picks a period or
  // rents: that replaces the phase, and the first then finds the page as on a reload.
  const shown: Phase = "account" in phase && phase.account !== undefined && phase.account !== wallet.account ? { kind: "select" } : phase;
  const shownPending = shown.kind === "pending" ? shown : null;
  const done = shown.kind === "done" ? shown : null;
  if (done) {
    // The rental's own end, once the index has it (the one this account rented, as read since); until then the days it was
    // sent for, from when it was sent.
    const executed = [done.rental, rental].find((r) => !!r && isRentalExecuted(r) && r.id === done.rental?.id && sameAddress(r.tenant, done.account));
    const end =
      (executed && rentalEndDate(executed)) ?? new Date((done.since ?? now) + (done.days ?? rental?.periods[periodIndex ?? 0]?.maxDays ?? 0) * DAY_MS);
    return (
      <div className="shop-landtoken shop-landtoken--rent">
        {back}
        <section className="shop-land-box" aria-labelledby="shop-rent-done">
          <h1 id="shop-rent-done">LAND rented</h1>
          {done.txUrl !== undefined ? (
            <p>You&apos;re renting this LAND until {shortDateText(end.getTime())}.</p>
          ) : (
            <p>Awesome! You've just rented {result.nft.name} until {shortDateText(end.getTime())}.</p>
          )}
          {done.txUrl || done.txHash ? (
            <p>
              <a href={done.txUrl ?? txHref(chainId, done.txHash!)} target="_blank" rel="noreferrer">
                View transaction
              </a>
            </p>
          ) : null}
          <ul className="shop-land-cta-list">
            <li>
              <a href={CREATOR_HUB_HREF}>
                Get creative with the Creator Hub<span>Easily create simpler scenes.</span>
              </a>
            </li>
            <li>
              <a href="https://docs.decentraland.org/creator/scene-editor/extend-with-code/overview" target="_blank" rel="noreferrer">
                Build more complex scenes with our SDK<span>Ideal if you have some technical background.</span>
              </a>
            </li>
            <li>
              <a href={CREATOR_HUB_HREF}>
                Manage LAND<span>Add an existing scene, or review permissions.</span>
              </a>
            </li>
          </ul>
        </section>
      </div>
    );
  }

  const open = isRentalOpen(rental);
  const partOfEstate = d.kind === "parcel" && !!d.estate;
  // A failed read keeps the answer before it, and a new one shows it meanwhile: only this listing's own counts.
  const notTaken = taken.status !== "error" && taken.data?.id === rental?.id && taken.data?.can === false;
  const unavailable =
    d.kind === "estate" && d.parcels.length === 0
      ? "This Estate has no parcels, so there is no land to rent."
      : notTaken
        ? NOT_TAKEN
        : null;
  const isOwner = !!wallet.account && isOwnedBy({ chainId, contractAddress, tokenId, owner: result.nft.owner }, wallet.account, rental);
  const offer = rental ? rentalOffer(rental, periodIndex, wallet.session, now) : null;
  const total = rental && periodIndex !== null ? pricePerRent(rental.periods[periodIndex]!) : null;
  // What the contract can take of it: null for a total over uint256, which a listing posted elsewhere may carry.
  const payable = parseManaWei(total);
  const view = !offer
    ? null
    : payable === null
      ? presentUnpriced(offer.eligibility)
      : presentPayment(offer, wallet.session, { manaBalance: balance.data != null ? (balance.data as ManaWei) : null });
  const manaOption = view?.options.find((o) => o.method === "mana") ?? null;
  const wrongNetwork = !!wallet.provider && !wallet.onChain(chainId);
  const canRent =
    open && !partOfEstate && !isOwner && !unavailable && periodIndex !== null && wallet.session.kind === "web3" && !!wallet.signer && !wrongNetwork && manaOption?.state.kind === "ready" && revalidation !== "checking";
  // A wallet's rent on its way, shown in its box below; when the box doesn't show (the listing read since is no longer open,
  // say), above it: what the account sent goes on either way.
  const walletBox = open && !partOfEstate && !isOwner && !unavailable && !!view && !byEmail && wallet.session.kind === "web3";
  const onItsWay =
    shown.kind === "renting" ? (
      <p role="status" aria-live="polite">
        {STAGE_TEXT[shown.stage]}
      </p>
    ) : shownPending ? (
      <div className="shop-land-note shop-land-note--warn" role="status">
        <Spinner variant="light" size={24} label="Checking with the network" />
        <p>{(shownPending.rented ? RENTAL_STILL_PENDING : RENT_APPROVAL_STILL_PENDING) + (nonceKnown(shownPending.txHash) ? "" : RELOAD_IF_CANCELLED)}</p>
        <a href={txHref(chainId, shownPending.txHash)} target="_blank" rel="noreferrer">
          View transaction
        </a>
      </div>
    ) : null;

  return (
    <div className="shop-landtoken shop-landtoken--rent" data-testid="land-rent-page">
      {back}
      <LandTokenMap result={result} tiles={tiles.data?.tiles ?? null} />
      <div className="shop-landtoken__container">
        <div className="shop-landtoken__info">
          <div className="shop-landtoken__left">
            <h1 className="shop-landtoken__title" id="shop-rent-title">
              Rent {result.nft.name}
            </h1>
            <LandTokenHighlights result={result} tiles={tiles.data?.tiles ?? null} />
            <section className="shop-land-box" aria-labelledby="shop-rent-title">
              {!open ? (
                <>
                  <p>
                    {isRentalExecuted(rental) && rental && rentalEndDate(rental) && !hasRentalEnded(rental, now)
                      ? `Rented until ${shortDateText(rentalEndDate(rental)!.getTime())}. It is not listed for rent right now.`
                      : "This LAND is not listed for rent right now."}{" "}
                    <Link to={tokenHref}>See its page</Link>
                  </p>
                  {/* What stopped the tenant's rental, such as the listing expiring, stays once the page reads it again. */}
                  {shown.kind === "outcome" && shown.outcome.kind === "failed" ? <p>{shown.outcome.text}</p> : null}
                </>
              ) : partOfEstate ? (
                <p>It's not possible to rent a parcel that belongs to an Estate. Rent the Estate instead from its page.</p>
              ) : isOwner ? (
                <p>
                  This is your LAND. <Link to={`${tokenHref}/manage`}>Manage its rental listing</Link>
                </p>
              ) : unavailable ? (
                <p>
                  {shown.kind === "outcome" ? shown.outcome.text : unavailable} <Link to={tokenHref}>See its page</Link>
                </p>
              ) : rental ? (
                <>
                  <fieldset className="shop-land-periods" disabled={shown.kind === "renting" || shown.kind === "pending"}>
                    <legend>Select a rental period</legend>
                    {rental.periods.map((p, i) => (
                      <label key={`${p.minDays}-${p.maxDays}-${i}`} className="shop-land-period">
                        <span>
                          {p.maxDays} days
                          <small>
                            From {shortDateText(now)} to {shortDateText(now + p.maxDays * DAY_MS)} · <Mana wei={p.pricePerDay} suffix="/day" />
                          </small>
                        </span>
                        <span className="shop-land-period__price">
                          <Mana wei={pricePerRent(p)} />
                          <Radio
                            name="shop-rent-period"
                            aria-label={`${p.maxDays} days`}
                            checked={periodIndex === i}
                            onChange={() => {
                              setPeriodIndex(i);
                              setPhase({ kind: "select" });
                            }}
                          />
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <p className="shop-land-page__sub">Paid in <ShopManaText network={manaNetworkOf(chainId)} /> on {chainLabel(chainId)}. 2.5% of the rent goes to the DAO.</p>
                </>
              ) : null}
              {walletBox ? null : onItsWay}
            </section>

            {open && !partOfEstate && !isOwner && !unavailable && view && byEmail ? (
              <section className="shop-land-box" aria-labelledby="shop-rent-pay">
                <h2 id="shop-rent-pay">Pay with MANA</h2>
                {total !== null ? (
                  <div className="shop-land-box__cols">
                    <div className="shop-land-box__col">
                      <span>Total</span>
                      <Mana wei={total} />
                    </div>
                  </div>
                ) : (
                  <p className="shop-land-page__sub">Select a period to see the total.</p>
                )}
                {total !== null && payable === null ? <p role="status">This LAND can&apos;t be rented: its price is too large.</p> : null}
                {shown.kind === "select" && shown.refused ? (
                  // In the box a wallet's refused rent shows its reason in.
                  <div className="shop-land-note shop-land-note--error" role="alert">
                    <p>{shown.refused}</p>
                  </div>
                ) : null}
                <div className="shop-land-actions">
                  <Button
                    size="md"
                    onClick={() => {
                      if (!rental || periodIndex === null) return;
                      // The review shows this LAND and rents the one the listing names: they have to be the same, as a wallet's rent checks first.
                      if (!listsThisLand(rental, chainId, contractAddress, tokenId)) return setPhase({ kind: "select", refused: ANOTHER_LAND });
                      setRenting({ rental, index: periodIndex, estate: d.kind === "estate" ? { parcels: d.parcels } : null });
                    }}
                    disabled={!rental || periodIndex === null || payable === null || revalidation === "checking"}
                  >
                    Rent
                  </Button>
                </div>
              </section>
            ) : open && !partOfEstate && !isOwner && !unavailable && view ? (
              // Past an email account's box above, the route lets only a web3 session in.
              wallet.session.kind !== "web3" ? null : (
                <section className="shop-land-box" aria-labelledby="shop-rent-pay">
                  <h2 id="shop-rent-pay">Pay with MANA</h2>
                  {wallet.accountMismatch ? (
                    <div className="shop-land-note shop-land-note--error" role="alert">
                      <p>
                        Your wallet switched to {wallet.walletAccount}, but you are signed in as {wallet.account}. Sign in again with the wallet you want to rent with; the
                        LAND will be rented to that account.
                      </p>
                      {wallet.host?.onSwitchAccount ? (
                        <Button size="sm" onClick={() => wallet.host?.onSwitchAccount?.()}>
                          Sign in with {wallet.walletAccount}
                        </Button>
                      ) : null}
                    </div>
                  ) : wrongNetwork ? (
                    <div className="shop-land-note shop-land-note--warn" role="status">
                      <p>
                        Your wallet is on {wallet.chainId ? chainLabel(wallet.chainId) : "another network"}. Renting runs on {chainLabel(chainId)}.
                      </p>
                      <Button size="sm" variant="secondary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(chainId)}>
                        {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(chainId)}`}
                      </Button>
                    </div>
                  ) : null}
                  {revalidation === "checking" ? (
                    <p role="status">Checking the price, availability and ownership again for this wallet…</p>
                  ) : revalidation === "changed" ? (
                    <p role="alert">The listing changed after the switch. Review the periods before renting.</p>
                  ) : null}
                  {total !== null ? (
                    <div className="shop-land-box__cols">
                      <div className="shop-land-box__col">
                        <span>Total</span>
                        <Mana wei={total} />
                      </div>
                      {balance.data != null ? (
                        <div className="shop-land-box__col">
                          <span>Your balance on {chainLabel(chainId)}</span>
                          <Mana wei={balance.data} />
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="shop-land-page__sub">Select a period to see the total.</p>
                  )}
                  {total !== null && payable === null ? (
                    <p role="status">This LAND can&apos;t be rented: its price is too large.</p>
                  ) : manaOption && manaOption.state.kind !== "ready" && total !== null ? (
                    <p role="status">{manaOption.state.kind === "insufficientMana" ? "You don't have enough MANA to rent this LAND for that period." : optionStateText("mana", manaOption.state)}</p>
                  ) : null}
                  {shown.kind === "select" && shown.note ? <p role="status">{shown.note}</p> : null}
                  {shown.kind === "select" ? (
                    <div className="shop-land-actions">
                      <Button size="md" onClick={() => setPhase({ kind: "confirm" })} disabled={!canRent}>
                        Rent
                      </Button>
                    </div>
                  ) : null}
                  {shown.kind === "confirm" && rental && periodIndex !== null && wallet.provider && wallet.signer ? (
                    <ConfirmRent
                      name={result.nft.name}
                      rental={rental}
                      periodIndex={periodIndex}
                      account={wallet.signer}
                      now={now}
                      onCancel={() => {
                        rentAttempts.end();
                        setPhase({ kind: "select" });
                      }}
                      onConfirm={async (operator) => {
                        const provider = wallet.provider!;
                        const tenant = wallet.signer!;
                        const sentAs = accountKind;
                        const period = rental.periods[periodIndex]!;
                        let hash: string | null = null;
                        let since: number | null = null;
                        setPhase({ kind: "renting", account: tenant, stage: "checking", txHash: null });
                        try {
                          const out = await acceptRentalListing({
                            provider,
                            review: rentAttempts.begin(),
                            account: tenant,
                            asset: { chainId, contractAddress, tokenId, openRentalId: result.nft.openRentalId ?? rental.id },
                            rental,
                            periodIndex,
                            operator,
                            agreedWei: pricePerRent(period),
                            parcels: d.kind === "estate" ? d.parcels : undefined,
                            client: props.client,
                            reader: props.reader,
                            poll: props.timing?.poll,
                            wait: props.timing?.wait,
                            onSubmitted: (h) => {
                              hash = h;
                              since = (props.now ?? Date.now)();
                            },
                            onStage: (stage, h) => setPhase({ kind: "renting", account: tenant, stage, txHash: h ?? hash }),
                          });
                          setPhase({ kind: "done", account: tenant, rental: out.rental, txHash: out.txHash, days: period.maxDays, since });
                        } catch (e) {
                          // What the page shows no longer holds: it is read again, so it doesn't offer the same rental.
                          if (e instanceof RentalUnavailableError) {
                            taken.reload();
                            asset.reload();
                          }
                          const outcome = txOutcome(e);
                          // A rental that confirmed while the index lags is not a failure, and one still confirming is
                          // reported once the watch below sees it end without confirming.
                          if (outcome.kind !== "indexing" && outcome.kind !== "pending") void reportShopFailure({ flow: "rent_land", error: e, chainId, account: sentAs });
                          if (outcome.kind !== "pending") return setPhase({ kind: "outcome", account: tenant, outcome, txHash: hash });
                          const { txHash, clears, allows } = outcome;
                          const { rentals } = landNetwork(chainId);
                          const look = () =>
                            hash
                              ? lookAtRental(rental, txHash, tenant, period.maxDays)
                              : clears
                                ? lookAtClearing(chainId as ChainId, txHash, tenant, rentals)
                                : lookAtApproval(chainId as ChainId, txHash, tenant, rentals, allows ?? pricePerRent(period));
                          setPhase({ kind: "pending", account: tenant, txHash, rented: hash ? rental : null, days: period.maxDays, since, sentAs, clears, look, error: e });
                        }
                      }}
                    />
                  ) : null}
                  {onItsWay}
                  {shown.kind === "outcome" ? (
                    <div className={`shop-land-note ${shown.outcome.kind === "failed" ? "shop-land-note--error" : "shop-land-note--warn"}`} role={shown.outcome.kind === "failed" ? "alert" : "status"}>
                      <p>{shown.outcome.text}</p>
                      {shown.txHash ? (
                        <a href={txHref(chainId, shown.txHash)} target="_blank" rel="noreferrer">
                          View transaction
                        </a>
                      ) : null}
                      {shown.outcome.kind === "declined" || (shown.outcome.kind === "failed" && shown.outcome.retry && !shown.txHash) ? (
                        <Button size="sm" variant="secondary" onClick={() => setPhase({ kind: "select" })}>
                          Try again
                        </Button>
                      ) : null}
                      {shown.outcome.kind === "failed" && !shown.outcome.retry ? (
                        <Button size="sm" variant="secondary" onClick={() => setPhase({ kind: "select" })}>
                          Back to the periods
                        </Button>
                      ) : null}
                      {shown.outcome.kind === "indexing" ? (
                        <Button size="sm" variant="secondary" onClick={asset.reload}>
                          Refresh
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              )
            ) : null}
          </div>
          <div className="shop-landtoken__right">
            <LandTokenDetails result={result} />
          </div>
        </div>
      </div>
      {renting && rentingFor ? (
        <EthereumRent
          rent={renting}
          item={rentItem(result)}
          onRented={(txUrl, days, since) => {
            endRent(rentingFor);
            setPhase({ kind: "done", account: rentingFor.account, rental: rental ?? ("rental" in renting ? renting.rental : null), txHash: null, txUrl, days, since });
            asset.reload();
          }}
          onClose={() => endRent(rentingFor)}
          env={props.ethereumEnv}
        />
      ) : null}
    </div>
  );
}

const ANOTHER_LAND = "This listing is for another LAND. Reload the page to see it as it is now. Nothing was sent.";

/** Whether `rental` lists the LAND or Estate this page shows. */
function listsThisLand(rental: RentalListing, chainId: number, contractAddress: string, tokenId: string): boolean {
  try {
    return rental.chainId === chainId && sameAddress(rental.contractAddress, contractAddress) && BigInt(rental.tokenId) === BigInt(tokenId);
  } catch {
    return false;
  }
}

/** The LAND or Estate an email account rents on Ethereum, as its rent's screens name it. */
function rentItem(result: NftResult): EthereumRentProps["item"] {
  return { name: result.nft.name, kind: landData(result).kind === "estate" ? "Estate" : "LAND", image: result.nft.image };
}

function ConfirmRent({
  name,
  rental,
  periodIndex,
  account,
  now,
  onCancel,
  onConfirm,
}: {
  name: string;
  rental: RentalListing;
  periodIndex: number;
  account: string;
  now: number;
  onCancel(): void;
  onConfirm(operator: string): void;
}) {
  const period = rental.periods[periodIndex]!;
  const total = pricePerRent(period);
  const [price, setPrice] = useState("");
  const [self, setSelf] = useState(true);
  const [operator, setOperator] = useState(account);
  const totalText = (() => {
    const whole = total / 10n ** 18n;
    const frac = (total % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
  })();
  const priceMatches = parseTypedMana(price) === total;
  const operatorValid = /^0x[0-9a-fA-F]{40}$/.test(operator) && !/^0x0{40}$/.test(operator);
  return (
    <form
      className="shop-land-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (priceMatches && operatorValid) onConfirm(operator.toLowerCase());
      }}
    >
      <p>
        You are about to rent <b>{name}</b> for <b>{period.maxDays}</b> days (from {shortDateText(now)} to {shortDateText(now + period.maxDays * DAY_MS)}) for a total price of{" "}
        <Mana wei={total} />.
      </p>
      <p>Please re-enter the price and the address who will have the operator permission to operate the LAND:</p>
      <InputWebCreatorTools label="Price (MANA)" inputMode="decimal" placeholder={totalText} value={price} error={typedManaProblem(price)} onChange={(e) => setPrice(e.target.value)} />
      <InputWebCreatorTools
        label="Operator address"
        value={operator}
        disabled={self}
        error={operatorValid ? undefined : "Please insert a valid address"}
        onChange={(e) => setOperator(e.target.value.trim())}
      />
      <CheckboxLabel
        label="I will be the operator of this LAND"
        checked={self}
        onCheckedChange={(on) => {
          setSelf(on);
          setOperator(on ? account : "");
        }}
      />
      <div className="shop-land-actions">
        <Button size="md" type="submit" disabled={!priceMatches || !operatorValid}>
          Confirm
        </Button>
        <Button size="md" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
