// from: marketplace@f3956826:webapp/src/components/AssetPage/SaleRentActionBox/{SaleRentActionBox,
// PeriodsDropdown/PeriodsDropdown}.tsx, webapp/src/components/Modals/{ConfirmRentModal/ConfirmRentModal,
// RentConfirmedModal/RentConfirmedModal,RentConfirmedModal/CTA/CTA}.tsx, webapp/src/modules/rental/sagas.ts
// (ACCEPT_RENTAL_LISTING)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";

import { Alert, Button, ShopManaText, ShopRentDialog, Spinner, type ShopRentDetails, type ShopRentItem, type ShopRentStep } from "@dcl/one-ui";
import type { ShopClient } from "@shop/api/shop";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { tokenAsset } from "@shop/model/asset";
import { accountLabel, evmAddress, sameAddress } from "@shop/model/address";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { AllowanceClearedError, CLEARING_FIRST } from "@shop/market/lib/allowance";
import { parseManaWei, parseRetypedMana, retypedManaProblem, type ManaWei } from "@shop/model/money";
import { ReviewEndedError } from "@shop/model/review";
import type { PurchaseOffer } from "@shop/model/purchase";
import { present, restrictions } from "@shop/payment/rule";
import { presentPayment, presentUnpriced } from "@shop/payment/present";
import { optionStateText } from "@shop/payment/copy";
import { BackLink, LandTokenDetails, LandTokenHighlights, LandTokenMap } from "../detail/components/LandBranch";
import { RentOperator } from "./RentOperator";
import { fetchNftResult, indexOutage, landData, type NftResult } from "@shop/land/api";
import { landCategoryOf, landNetwork } from "@shop/land/contracts";
import { AllowanceShortError, erc20Abi, readContract, rpcReader, TxRevertedError, txHref, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useTxWatch, type TxEnd, type TxLook } from "../market/components/useTxWatch";
import { lookAtApproval, lookAtClearing } from "../market/purchase/lookAtPurchase";
import { RELOAD_IF_CANCELLED } from "../market/lib/tx";
import { manaNetworkOf, useShopAccountKind } from "../market/components/kit";
import { reportShopFailure, type ShopAccountKind } from "../market/lib/failureReport";
import { nonceKnown } from "@shop/market/lib/sent";
import { Mana, manaText, mediumDateText, operatorText, shortDateText } from "./format";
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
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { acceptRentalListing, APPROVAL_STAYS, lookAtRental, NOT_TAKEN, RentalUnavailableError, rentalsCanTake, type RentalTxStage } from "./rentals";
import { fetchTiles, type TilesResult } from "./tiles";
import { REVERTED, txOutcome, type TxOutcome } from "./txText";
import { useLandWallet } from "./useLandWallet";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { confirmRented } from "../market/lib/confirmed-sales";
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

/** The steps of the rent dialog that send something: Confirm's Continue (the MANA approval, when one is needed) and Rent. */
type SendingStep = "confirm" | "rent";

/**
 * The rent a wallet confirms, as Review showed it when Confirm opened: what is typed is for these terms, and each send takes
 * them from here and never from what the page read since. Once the page, the account or the wallet no longer has them
 * (`holds`), nothing more is sent, and the rent is reviewed and typed again.
 */
type RentTerms = {
  account: string;
  provider: Eip1193Provider;
  /** The LAND's chain. */
  chainId: number;
  rental: RentalListing;
  openRentalId: string;
  periodIndex: number;
  totalWei: bigint;
  operator: string;
  /** An Estate's parcels, as the page showed them. */
  parcels?: readonly { x: number; y: number }[];
};

type Phase =
  /** `refused`: why an email account's rent didn't open. `changed`: the terms confirmed changed before they were sent. */
  | { kind: "select"; refused?: string; changed?: boolean }
  | { kind: "review" }
  /** Another operator being chosen, from Review's Change. */
  | { kind: "operator" }
  /** `note`: about the account's MANA approval, such as an earlier one it cleared. */
  | { kind: "confirm"; note?: string }
  | { kind: "renting"; at: SendingStep; stage: RentalTxStage; txHash: string | null }
  /** The MANA approval went through (`txHash`): the rent is the tenant's to press. */
  | { kind: "approved"; txHash: string }
  /** Nothing left to approve: the rent is the tenant's to press. */
  | { kind: "ready" }
  /**
   * Rented by this account. `days`: the days it took, `since`: when it was sent (epoch ms), and `txUrl`: its transaction, if known.
   */
  | { kind: "done"; rental: RentalListing | null; days: number | null; since: number | null; txUrl: string | null }
  /**
   * Sent and still confirming, with how to look at it: the rental, when that is what it is, or the MANA approval or clearing
   * before it. `days` and `since`: the period sent and when, for a rental; `sentAs`: the kind of account that sent it;
   * `short`: an earlier approval, for less than this rental takes.
   */
  | {
      kind: "pending";
      txHash: string;
      chainId: number;
      rented: RentalListing | null;
      days: number;
      since: number | null;
      sentAs: ShopAccountKind;
      clears: boolean;
      short: boolean;
      look: () => Promise<TxLook>;
      error: unknown;
    }
  | { kind: "outcome"; at: SendingStep; outcome: Exclude<TxOutcome, { kind: "pending" }>; txHash: string | null };

/** An account's rent on this page: what it chose, typed and sent. Each account has its own, so none reads or replaces another's. */
type RentDraft = {
  phase: Phase;
  /** Who it named as the LAND's operator from Review's Change; itself when null. */
  operator: string | null;
  /** The total, typed again on Confirm. */
  typed: string;
  terms: RentTerms | null;
  /** A MANA approval of its own confirmed and no rental spent it since: what stops the rental says the approval stays. */
  approved: boolean;
};

const NEW_DRAFT: RentDraft = { phase: { kind: "select" }, operator: null, typed: "", terms: null, approved: false };

type Drafts = Record<string, RentDraft>;
type ChangeDraft = (account: string, change: (draft: RentDraft) => Partial<RentDraft>) => void;

const draftKey = (account: string | null | undefined) => account?.toLowerCase() ?? "";

/** What was sent and is still confirming, while the page keeps looking at it. */
const RENTAL_STILL_PENDING = "Your rental was sent, and the network hasn't confirmed it yet. We'll keep checking here. You can also leave: it goes on either way.";
const RENTAL_DROPPED = "Your rental was cancelled or replaced in your wallet. Nothing was rented.";
const RENT_CLEARING_DROPPED = "The transaction that clears your earlier MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one.";
const RENT_APPROVAL_DROPPED = "Your MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one.";
const DECLINED_RENTAL = `You declined the request in your wallet. ${APPROVAL_STAYS}`;
const RENT_ALLOWANCE_SHORT = "Your MANA approval no longer covers this rental, so it wasn't sent. Type the total to approve it again.";
const RENT_ALLOWANCE_CLEARED = "Your earlier MANA approval was cleared. Continue to finish your rental: your wallet will ask for the new one first.";
/** Where the dialog's Go to My LAND goes: the LAND the account rents. */
const MY_RENTED_LAND = "/shop/my-items?section=land&tab=rented";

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
  const contractAddress = (props.contractAddress ?? params.contractAddress ?? "").toLowerCase();
  const tokenId = props.tokenId ?? params.tokenId ?? "";
  // Another LAND is another page: nothing chosen, or about to be sent, for this one goes on to it.
  return <RentOf key={`${contractAddress}/${tokenId}`} {...props} contractAddress={contractAddress} tokenId={tokenId} />;
}

type RentOfProps = RentPageProps & { contractAddress: string; tokenId: string };

/** The rent page of one LAND, with each account's rent on it, and what each sent followed to its end whoever is signed in. */
function RentOf(props: RentOfProps) {
  const [drafts, setDrafts] = useState<Drafts>({});
  const change: ChangeDraft = (account, next) =>
    setDrafts((all) => {
      const draft = all[draftKey(account)] ?? NEW_DRAFT;
      return { ...all, [draftKey(account)]: { ...draft, ...next(draft) } };
    });
  // Draws the page again after each look: what it says of a transaction depends on what the node told about it.
  const [, setLooks] = useState(0);
  // How many transactions confirmed after the page stopped waiting for them: the LAND is read again after each.
  const [settled, setSettled] = useState(0);
  return (
    <>
      {Object.entries(drafts).map(([account, { phase }]) =>
        phase.kind === "pending" ? (
          <SentWatch
            key={`${account}/${phase.txHash}`}
            sent={phase}
            watchMs={props.timing?.watchMs}
            onLook={() => setLooks((n) => n + 1)}
            onEnd={(end) => {
              // Reported only now that it ended without confirming: a reverted one as such, a dropped one as it was sent,
              // pending. As the account that sent it, whichever is signed in now.
              if (end !== "confirmed")
                void reportShopFailure({ flow: "rent_land", error: end === "reverted" ? new TxRevertedError(phase.txHash) : phase.error, chainId: phase.chainId, account: phase.sentAs });
              else {
                setSettled((n) => n + 1);
                if (phase.rented) confirmRented(phase.rented, { listing: phase.rented.id, days: phase.days, sentAt: phase.since }, account);
              }
              change(account, () => endOfSent(phase, end));
            }}
          />
        ) : null,
      )}
      <RentView {...props} drafts={drafts} change={change} settled={settled} />
    </>
  );
}

const ALLOWANCE_SHORT: Partial<RentDraft> = { phase: { kind: "confirm", note: RENT_ALLOWANCE_SHORT }, typed: "", approved: false };

/** What an account's draft holds once what it sent ended. */
function endOfSent({ rented, txHash, chainId, clears, short, days, since }: Extract<Phase, { kind: "pending" }>, end: TxEnd): Partial<RentDraft> {
  const at = rented ? "rent" : "confirm";
  if (end === "dropped") return { phase: { kind: "outcome", at, outcome: { kind: "failed", text: rented ? RENTAL_DROPPED : clears ? RENT_CLEARING_DROPPED : RENT_APPROVAL_DROPPED, retry: true }, txHash: null } };
  if (end === "reverted") return { phase: { kind: "outcome", at, outcome: REVERTED, txHash: rented ? txHash : null } };
  if (rented) return { phase: { kind: "done", rental: rented, days, since, txUrl: txHref(chainId, txHash) }, approved: false };
  // An earlier approval that doesn't reach this total: the one it takes is still to come, from Confirm.
  if (short && !clears) return ALLOWANCE_SHORT;
  // The rental itself is the tenant's to press: the LAND may have changed while the approval confirmed. After a clearing,
  // the approval is still to come, from Confirm.
  return clears ? { phase: { kind: "confirm", note: RENT_ALLOWANCE_CLEARED }, approved: false } : { phase: { kind: "approved", txHash }, approved: true };
}

/** Follows one transaction to its end, whoever is signed in. */
function SentWatch({ sent, watchMs, onLook, onEnd }: { sent: Extract<Phase, { kind: "pending" }>; watchMs?: number; onLook(): void; onEnd(end: TxEnd): void }) {
  useTxWatch(sent.txHash, () => sent.look().finally(onLook), onEnd, watchMs);
  return null;
}

function RentView({ drafts, change, settled, ...props }: RentOfProps & { drafts: Drafts; change: ChangeDraft; settled: number }) {
  const { contractAddress, tokenId } = props;
  // The tenant's confirmation of a rental (`@shop/model/review`): begun by each send, ended on cancel, when another account
  // or wallet takes over and when the page goes.
  const rentAttempts = useReviewAttempts();
  const accountKind = useShopAccountKind();
  const location = useLocation();
  const navigate = useNavigate();
  const wallet = useLandWallet();
  const land = useMemo(() => landCategoryOf(contractAddress), [contractAddress]);
  const asset = useResource((signal) => fetchNftResult(contractAddress, tokenId, { client: props.client ?? shopClient(), signal }), [contractAddress, tokenId, props.client, wallet.revision]);
  const tiles = useResource<TilesResult>(land ? (signal) => (props.loadTiles ? props.loadTiles(signal) : fetchTiles({ signal })) : null, [!!land]);
  const [pickedPeriod, setPeriodIndex] = useState<number | null>(() => {
    const raw = new URLSearchParams(location.search).get("period");
    const n = raw === null || raw === "" ? NaN : Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  });
  // This account's rent. What another one chose or sent is its own, and shows again once it signs back in.
  const me = draftKey(wallet.account);
  const { phase: shown, operator: named, typed, terms, approved } = drafts[me] ?? NEW_DRAFT;
  const setPhase = (phase: Phase) => change(me, () => ({ phase }));
  const pick = (index: number) => {
    setPeriodIndex(index);
    change(me, () => ({ phase: { kind: "select" }, typed: "" }));
  };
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
  // Work not sent yet ends with the account or the wallet it was confirmed for: a prompt still to come never opens then.
  useLayoutEffect(() => () => rentAttempts.end(), [rentAttempts, wallet.account, wallet.provider]);
  useEffect(() => {
    if (wallet.revision !== seenRevision.current) {
      seenRevision.current = wallet.revision;
      setRevalidation("checking");
      // What each account chose before the change is reviewed and typed again: the listing is read again for this wallet.
      // What one sent (an approval that went through, an earlier approval it cleared) stays.
      for (const account of Object.keys(drafts))
        change(account, ({ phase: p }) => ({ typed: "", phase: p.kind === "review" || p.kind === "operator" || (p.kind === "confirm" && p.note === undefined) ? { kind: "select" } : p }));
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
  // What an account sent confirmed after the page stopped waiting for it: the LAND and what the contract can take are read
  // again, so what follows is offered on what holds now.
  const { reload: readAgain } = asset;
  const { reload: readTakenAgain } = taken;
  useEffect(() => {
    if (settled === 0) return;
    readAgain();
    readTakenAgain();
  }, [settled, readAgain, readTakenAgain]);
  // The LAND's parcels, for an Estate: what it is rented with.
  const parcels = useMemo(() => {
    const data = result ? landData(result) : null;
    return data?.kind === "estate" ? data.parcels : undefined;
  }, [result]);
  /** Whether the page, the account and the wallet still have the terms that were confirmed. */
  const holds = (t: RentTerms) =>
    sameAddress(t.account, wallet.account) && t.provider === wallet.provider && !!rental && sameListing(t.rental, rental) && sameParcels(t.parcels, parcels);
  const unsent = shown.kind === "confirm" || shown.kind === "approved" || shown.kind === "ready";
  const moved = unsent && !!terms && isRentalOpen(rental) && asset.status === "ready" && !!wallet.provider && !holds(terms);
  useEffect(() => {
    if (moved) change(me, () => ({ phase: { kind: "select", changed: true }, typed: "", terms: null }));
    // `change` only sets state.
  }, [moved, me]); // eslint-disable-line react-hooks/exhaustive-deps
  // A rental that confirmed before the index had it: once the page reads the LAND rented to this account, it is done.
  const lagged = shown.kind === "outcome" && shown.outcome.kind === "indexing" ? shown : null;
  const caughtUp = !!lagged && !!terms && !!rental && rental.id === terms.rental.id && isRentalExecuted(rental) && sameAddress(rental.tenant, wallet.account);
  useEffect(() => {
    if (caughtUp)
      change(me, () => ({ phase: { kind: "done", rental, days: terms.rental.periods[terms.periodIndex]?.maxDays ?? null, since: null, txUrl: lagged.txHash && txHref(terms.chainId, lagged.txHash) } }));
    // `change` only sets state.
  }, [caughtUp, me]); // eslint-disable-line react-hooks/exhaustive-deps
  // The owner who listed it, as the dialog names them.
  const lessor = asset.data?.rental?.lessor ?? asset.data?.nft.owner ?? null;
  const { profile: lessorProfile } = useCreatorProfile(lessor);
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
  const close = () => {
    rentAttempts.end();
    navigate(tokenHref);
  };

  const shownPending = shown.kind === "pending" ? shown : null;
  // What the account sent, or is about to send, stays in the dialog whatever the listing reads since.
  const started = shown.kind === "renting" || shown.kind === "pending" || shown.kind === "outcome" || shown.kind === "approved" || shown.kind === "ready";
  const done = shown.kind === "done" ? shown : null;
  const item = rentDialogItem(result, lessor, lessorProfile);

  if (done) {
    // The rental's own end, once the index has it (the one this account rented, as read since); until then the days it was
    // sent for, from when it was sent.
    const executed = [done.rental, rental].find((r) => !!r && isRentalExecuted(r) && r.id === done.rental?.id && sameAddress(r.tenant, wallet.account));
    const end =
      (executed && rentalEndDate(executed)) ?? new Date((done.since ?? now) + (done.days ?? rental?.periods[periodIndex ?? 0]?.maxDays ?? 0) * DAY_MS);
    return (
      <RentBackground result={result} tiles={tiles.data?.tiles ?? null} back={back}>
        <ShopRentDialog
          item={item}
          step={{
            kind: "rented",
            until: mediumDateText(end.getTime()),
            txHref: done.txUrl ?? undefined,
            myLand: {
              href: MY_RENTED_LAND,
              onClick: (event) => {
                event.preventDefault();
                navigate(MY_RENTED_LAND);
              },
            },
            onDone: close,
          }}
          onClose={close}
        />
      </RentBackground>
    );
  }

  const open = isRentalOpen(rental);
  const partOfEstate = d.kind === "parcel" && !!d.estate;
  // A failed read keeps the answer before it, and a new one shows it meanwhile: only this listing's own counts.
  const notTaken = taken.status !== "error" && taken.data?.id === rental?.id && taken.data?.can === false;
  const noParcels = d.kind === "estate" && d.parcels.length === 0;
  const isOwner = !!wallet.account && isOwnedBy({ chainId, contractAddress, tokenId, owner: result.nft.owner }, wallet.account, rental);
  // From Confirm on, the period confirmed, whatever another account picked on this page since.
  const confirmed = shown.kind === "select" || shown.kind === "review" || shown.kind === "operator" ? null : terms;
  const offeredIndex = confirmed && rental && confirmed.periodIndex < rental.periods.length ? confirmed.periodIndex : periodIndex;
  const offer = rental ? rentalOffer(rental, offeredIndex, wallet.session, now) : null;
  const period = rental && offeredIndex !== null ? rental.periods[offeredIndex]! : null;
  const total = period ? pricePerRent(period) : null;
  // What the contract can take of it: null for a total over uint256, which a listing posted elsewhere may carry.
  const payable = parseManaWei(total);
  const view = !offer
    ? null
    : payable === null
      ? presentUnpriced(offer.eligibility)
      : presentPayment(offer, wallet.session, { manaBalance: balance.data != null ? (balance.data as ManaWei) : null });
  const manaOption = view?.options.find((o) => o.method === "mana") ?? null;
  const wrongNetwork = !!wallet.provider && !wallet.onChain(chainId);
  const rentable = open && !partOfEstate && !isOwner && !noParcels && !!view;
  const canRent = rentable && !notTaken && offeredIndex !== null && wallet.session.kind === "web3" && !!wallet.signer && !wrongNetwork && manaOption?.state.kind === "ready" && revalidation !== "checking";
  const byWallet = wallet.session.kind === "web3" && !byEmail;
  // Who will deploy to the LAND while it is rented: the tenant, unless Review's Change named another for this account. Shown
  // while the wallet is on another account too, which renting refuses.
  const operator = named ?? (wallet.account ? wallet.account.toLowerCase() : null);
  // What the dialog's steps show: from Confirm on, the terms confirmed.
  const stepPeriod = confirmed ? (confirmed.rental.periods[confirmed.periodIndex] ?? null) : period;
  const stepTotal = stepPeriod ? pricePerRent(stepPeriod) : null;
  const stepOperator = confirmed ? confirmed.operator : operator;
  const details: ShopRentDetails | null =
    stepPeriod && stepTotal !== null && stepOperator
      ? {
          period: `${stepPeriod.maxDays} ${stepPeriod.maxDays === 1 ? "day" : "days"} · until ${shortDateText(now + stepPeriod.maxDays * DAY_MS)}`,
          total: manaText(stepTotal),
          operator: operatorText(stepOperator, wallet.account),
        }
      : null;
  // Review's Continue: Confirm opens on the rent as Review shows it.
  const openConfirm = () => {
    if (!rental || period === null || periodIndex === null || !wallet.provider || !wallet.signer || !operator) return;
    const next: RentTerms = {
      account: wallet.signer,
      provider: wallet.provider,
      chainId,
      rental,
      openRentalId: result.nft.openRentalId ?? rental.id,
      periodIndex,
      totalWei: pricePerRent(period),
      operator,
      parcels,
    };
    change(me, () => ({ phase: { kind: "confirm" }, terms: next, typed: "" }));
  };

  // A wallet's rent, on the terms confirmed: Confirm's Continue reads everything and sends the MANA approval when one is
  // needed, and stops before the rental; Rent reads everything again and sends the rental, and never asks for an approval.
  const send = async (at: SendingStep) => {
    if (!terms || !wallet.signer) return;
    if (!holds(terms)) return change(me, () => ({ phase: { kind: "select", changed: true }, typed: "", terms: null }));
    const { account: tenant, rental: listing, totalWei } = terms;
    const sentAs = accountKind;
    const period = listing.periods[terms.periodIndex]!;
    let hash: string | null = null;
    let since: number | null = null;
    // Whether this call's own approval confirmed, and whether it got as far as asking the wallet for anything.
    let granted = false;
    let asked = false;
    const mine = (next: Partial<RentDraft>) => change(tenant, () => next);
    mine({ phase: { kind: "renting", at, stage: "checking", txHash: null } });
    const input = {
      provider: terms.provider,
      review: rentAttempts.begin(),
      account: tenant,
      asset: { chainId: terms.chainId, contractAddress, tokenId, openRentalId: terms.openRentalId },
      rental: listing,
      periodIndex: terms.periodIndex,
      operator: terms.operator,
      agreedWei: totalWei,
      approvedBefore: approved,
      onApproved: () => {
        granted = true;
        mine({ approved: true });
      },
      parcels: terms.parcels,
      client: props.client,
      reader: props.reader,
      poll: props.timing?.poll,
      wait: props.timing?.wait,
      onSubmitted: (h: string) => {
        hash = h;
        since = (props.now ?? Date.now)();
      },
      onStage: (stage: RentalTxStage, h?: string) => {
        if (stage !== "checking") asked = true;
        // The network confirmed it. The server still has to, and its tenant may not wait here for that.
        if (stage === "indexing") confirmRented(listing, { listing: listing.id, days: period.maxDays, sentAt: since }, tenant);
        mine({ phase: { kind: "renting", at, stage, txHash: h ?? hash } });
      },
    };
    try {
      if (at === "confirm") {
        const ready = await acceptRentalListing({ ...input, stopBeforeRent: true });
        return mine(ready.approval ? { phase: { kind: "approved", txHash: ready.approval } } : { phase: { kind: "ready" } });
      }
      const out = await acceptRentalListing({ ...input, rentOnly: true });
      mine({ phase: { kind: "done", rental: out.rental, days: period.maxDays, since, txUrl: hash && txHref(terms.chainId, hash) }, approved: false });
    } catch (e) {
      // The account or the wallet changed before the wallet was asked: nothing more was sent, and it is reviewed again.
      if (e instanceof ReviewEndedError) return mine({ phase: { kind: "select", changed: true }, typed: "", terms: null });
      // The approval was spent or taken back since: a new one is the tenant's to confirm, never asked for by Rent.
      if (e instanceof AllowanceShortError) return mine(ALLOWANCE_SHORT);
      // What the page shows no longer holds: it is read again, so it doesn't offer the same rental.
      if (e instanceof RentalUnavailableError) {
        taken.reload();
        asset.reload();
      }
      const ended = txOutcome(e);
      // A read that failed with the approval in place, before the wallet was asked for the rental, says that it stays. Not
      // after a clearing, whose approval didn't go through.
      const stays = (granted || (approved && !asked)) && !hash && !(e instanceof AllowanceClearedError);
      const outcome = ended.kind === "failed" && stays && !ended.text.includes(APPROVAL_STAYS) ? { ...ended, text: `${ended.text.replace(/[^.!?…]$/, "$&.")} ${APPROVAL_STAYS}` } : ended;
      // A rental that confirmed while the index lags is not a failure, and one still confirming is reported once the watch
      // sees it end without confirming.
      if (outcome.kind !== "indexing" && outcome.kind !== "pending") void reportShopFailure({ flow: "rent_land", error: e, chainId, account: sentAs });
      if (outcome.kind !== "pending")
        return mine({
          phase: { kind: "outcome", at, outcome: outcome.kind === "declined" && approved ? { ...outcome, text: DECLINED_RENTAL } : outcome, txHash: hash },
          // Cleared, or spent by a rental that confirmed while the index lags.
          ...(e instanceof AllowanceClearedError || outcome.kind === "indexing" ? { approved: false } : {}),
        });
      const { txHash, clears, allows } = outcome;
      const { rentals } = landNetwork(terms.chainId);
      const look = () =>
        hash
          ? lookAtRental(listing, txHash, tenant, period.maxDays)
          : clears
            ? lookAtClearing(terms.chainId as ChainId, txHash, tenant, rentals)
            : lookAtApproval(terms.chainId as ChainId, txHash, tenant, rentals, allows ?? totalWei);
      mine({ phase: { kind: "pending", txHash, chainId: terms.chainId, rented: hash ? listing : null, days: period.maxDays, since, sentAs, clears, short: allows !== null && allows < totalWei, look, error: e }, ...(hash ? {} : { approved: false }) });
    }
  };

  // What keeps the rent from going on, on each step it blocks.
  const blockers: ReactNode[] = [];
  if (byWallet && wallet.accountMismatch)
    blockers.push(
      <Alert
        key="account"
        tone="error"
        control={
          wallet.host?.onSwitchAccount ? (
            <Button size="sm" onClick={() => wallet.host?.onSwitchAccount?.()}>
              Sign in with {wallet.walletAccount}
            </Button>
          ) : undefined
        }
      >
        Your wallet switched to {wallet.walletAccount}, but you are signed in as {wallet.account}. Sign in again with the wallet you want to rent with; the LAND will be
        rented to that account.
      </Alert>,
    );
  else if (byWallet && wrongNetwork)
    blockers.push(
      <Alert
        key="network"
        tone="warning"
        role="status"
        control={
          <Button size="sm" variant="secondary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(chainId)}>
            {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(chainId)}`}
          </Button>
        }
      >
        Your wallet is on {wallet.chainId ? chainLabel(wallet.chainId) : "another network"}. Renting runs on {chainLabel(chainId)}.
      </Alert>,
    );
  if (byWallet && revalidation === "checking")
    blockers.push(
      <Alert key="recheck" tone="info" role="status">
        Checking the price, availability and ownership again for this wallet…
      </Alert>,
    );
  else if (byWallet && shown.kind === "select" && shown.changed)
    blockers.push(
      <Alert key="changed" tone="warning" role="alert">
        Your wallet or the listing changed after you confirmed this rental, so it wasn&apos;t sent. Review it again before renting.{approved ? " Your MANA approval stays." : ""}
      </Alert>,
    );
  else if (byWallet && revalidation === "changed")
    blockers.push(
      <Alert key="changed" tone="warning" role="alert">
        The listing changed after the switch. Review the periods before renting.
      </Alert>,
    );
  if (total !== null && payable === null)
    blockers.push(
      <Alert key="large" tone="error" role="status">
        This LAND can&apos;t be rented: its price is too large.
      </Alert>,
    );
  else if (byWallet && manaOption && manaOption.state.kind !== "ready" && total !== null)
    blockers.push(
      <Alert key="mana" tone="error" role="status">
        {manaOption.state.kind === "insufficientMana" ? "You don't have enough MANA to rent this LAND for that period." : optionStateText("mana", manaOption.state)}
      </Alert>,
    );

  // A send that ended with nothing on its way is retried with the step's own Continue or Rent, which reads everything again.
  const retries = shown.kind === "outcome" && (shown.outcome.kind === "declined" || (shown.outcome.kind === "failed" && shown.outcome.retry && !shown.txHash));
  const outcomeAt = (at: SendingStep) =>
    shown.kind === "outcome" && shown.at === at ? (
      <RentOutcome
        key="outcome"
        outcome={shown.outcome}
        txUrl={shown.txHash ? txHref(chainId, shown.txHash) : null}
        onPeriods={() => setPhase({ kind: "select" })}
        onRefresh={asset.reload}
      />
    ) : null;
  const notices = (...extra: ReactNode[]) => {
    const all = [...extra.filter((n) => n !== null && n !== undefined && n !== false), ...blockers];
    return all.length ? <>{all}</> : undefined;
  };
  const balanceShown = balance.data != null ? <Mana wei={balance.data} /> : undefined;

  let dialog: ReactNode = null;
  // Its owner hasn't let the Rentals contract take it: nothing to rent, unless what the account started is still on screen.
  const cant = rentable && notTaken && shown.kind !== "renting" && shown.kind !== "pending" && !renting;
  if (cant) {
    dialog = <ShopRentDialog item={item} step={{ kind: "cant", reason: shown.kind === "outcome" && shown.outcome.kind === "failed" ? shown.outcome.text : approved ? `${NOT_TAKEN} ${APPROVAL_STAYS}` : NOT_TAKEN }} onClose={close} />;
  } else if (renting && rentingFor) {
    // With the capability off too: what was sent stays on screen until it ends (`staysOnceSent`).
    dialog = (
      <EthereumRent
        rent={renting}
        item={rentItem(result)}
        shown={"kind" in renting ? undefined : item}
        now={now}
        onBack={() => endRent(rentingFor)}
        onRented={(txUrl, days, since) => {
          endRent(rentingFor);
          confirmRented({ contractAddress, tokenId, chainId }, { listing: rental?.id ?? null, days, sentAt: since }, rentingFor.account);
          change(rentingFor.account, () => ({ phase: { kind: "done", rental: rental ?? ("rental" in renting ? renting.rental : null), days, since, txUrl } }));
          asset.reload();
        }}
        onClose={() => endRent(rentingFor)}
        env={props.ethereumEnv}
      />
    );
  } else if (rental && rentable && byEmail) {
    dialog = (
      <ShopRentDialog
        item={item}
        step={{
          kind: "periods",
          periods: rental.periods.map((p) => ({ days: p.maxDays, total: manaText(pricePerRent(p)) })),
          picked: periodIndex,
          onPick: pick,
          canContinue: periodIndex !== null && payable !== null && revalidation !== "checking",
          onContinue: () => {
            if (periodIndex === null) return;
            // The review shows this LAND and rents the one the listing names: they have to be the same, as a wallet's rent checks first.
            if (!listsThisLand(rental, chainId, contractAddress, tokenId)) return setPhase({ kind: "select", refused: ANOTHER_LAND });
            setRenting({ rental, index: periodIndex, estate: d.kind === "estate" ? { parcels: d.parcels } : null });
          },
        }}
        notice={notices(
          shown.kind === "select" && shown.refused ? (
            <Alert key="refused" tone="error">
              {shown.refused}
            </Alert>
          ) : null,
          <DaoShare key="dao" chainId={chainId} />,
        )}
        onClose={close}
      />
    );
  } else if (rental && rentable && wallet.session.kind === "signedOut") {
    // A signed-out visitor picks its period and signs in to rent it: it comes back to this page with that period picked.
    dialog = (
      <ShopRentDialog
        item={item}
        step={{
          kind: "periods",
          periods: rental.periods.map((p) => ({ days: p.maxDays, total: manaText(pricePerRent(p)) })),
          picked: periodIndex,
          onPick: pick,
          canContinue: periodIndex !== null && !!wallet.host?.onSignIn,
          onContinue: () => {
            if (periodIndex !== null) wallet.host?.onSignIn?.({ returnTo: `${location.pathname}?period=${periodIndex}` });
          },
        }}
        notice={<DaoShare chainId={chainId} />}
        onClose={close}
      />
    );
  } else if (byWallet && (shown.kind === "approved" || shown.kind === "ready" ? !!terms && open : started ? !!terms : !!rental && rentable)) {
    let step: ShopRentStep | null = null;
    let notice: ReactNode = undefined;
    if (shown.kind === "operator" && wallet.signer) {
      const tenant = wallet.signer;
      dialog = (
        <RentOperator
          account={tenant}
          subject={result.nft.name}
          onContinue={(chosen) => {
            change(tenant, () => ({ operator: chosen, typed: "", phase: { kind: "review" } }));
          }}
          onClose={() => setPhase({ kind: "review" })}
        />
      );
    } else if (shown.kind === "review" && details) {
      notice = notices();
      step = {
        kind: "review",
        details: { ...details, onChangeOperator: () => setPhase({ kind: "operator" }) },
        hideOperatorNote: notice !== undefined,
        canContinue: canRent,
        onContinue: openConfirm,
        onBack: () => setPhase({ kind: "select" }),
      };
    } else if ((shown.kind === "confirm" || (shown.kind === "renting" && shown.at === "confirm") || (shown.kind === "outcome" && shown.at === "confirm")) && details && stepTotal !== null) {
      step = {
        kind: "confirm",
        details,
        typed,
        onTyped: (value) => change(me, () => ({ typed: value })),
        typedError: retypedManaProblem(typed),
        canContinue: canRent && !!terms && (retries || (shown.kind === "confirm" && holds(terms))) && parseRetypedMana(typed) === terms.totalWei,
        onContinue: () => void send("confirm"),
        busy: shown.kind === "renting" ? STAGE_TEXT[shown.stage] : undefined,
        onBack: () => {
          rentAttempts.end();
          setPhase({ kind: "review" });
        },
      };
      notice = notices(
        shown.kind === "confirm" && shown.note ? (
          <Alert key="note" tone={shown.note === RENT_ALLOWANCE_SHORT ? "warning" : "info"} role="status">
            {shown.note}
          </Alert>
        ) : null,
        outcomeAt("confirm"),
      );
    } else if ((shown.kind === "approved" || (shownPending && !shownPending.rented)) && stepTotal !== null) {
      const txHash = shown.kind === "approved" ? shown.txHash : shownPending!.txHash;
      step = {
        kind: "approval",
        total: manaText(stepTotal),
        balance: balance.data != null ? manaText(balance.data) : undefined,
        confirmed: shown.kind === "approved",
        clearing: !!shownPending?.clears,
        txHref: txHref(chainId, txHash),
        hint: shownPending && !nonceKnown(shownPending.txHash) ? RELOAD_IF_CANCELLED.trim() : undefined,
        onContinue: () => setPhase({ kind: "ready" }),
        onBack: () => setPhase({ kind: "confirm" }),
      };
    } else if ((shown.kind === "ready" || (shown.kind === "renting" && shown.at === "rent") || (shown.kind === "outcome" && shown.at === "rent") || (shownPending && shownPending.rented)) && details && stepPeriod) {
      step = {
        kind: "rent",
        details,
        days: stepPeriod.maxDays,
        busy: shown.kind === "renting" ? STAGE_TEXT[shown.stage] : undefined,
        sent: !!shownPending || !!lagged,
        canRent: canRent && !!terms && (retries || (shown.kind === "ready" && holds(terms))),
        onRent: () => void send("rent"),
        onBack: () => {
          rentAttempts.end();
          setPhase({ kind: "confirm" });
        },
      };
      notice = notices(
        shownPending ? (
          <Alert
            key="sent"
            tone="warning"
            role="status"
            icon={<Spinner variant="light" size={20} aria-hidden />}
            action={
              <a href={txHref(chainId, shownPending.txHash)} target="_blank" rel="noreferrer">
                View transaction
              </a>
            }
          >
            {RENTAL_STILL_PENDING + (nonceKnown(shownPending.txHash) ? "" : RELOAD_IF_CANCELLED)}
          </Alert>
        ) : null,
        outcomeAt("rent"),
      );
    } else if (rental && (shown.kind === "select" || shown.kind === "review" || shown.kind === "operator" || shown.kind === "confirm")) {
      step = {
        kind: "periods",
        periods: rental.periods.map((p) => ({ days: p.maxDays, total: manaText(pricePerRent(p)) })),
        picked: periodIndex,
        onPick: pick,
        canContinue: canRent,
        onContinue: () => setPhase({ kind: "review" }),
      };
      // What the rent goes to steps aside while a notice says what to act on.
      notice = notices(blockers.length === 0 ? <DaoShare key="dao" chainId={chainId} /> : null);
    }
    if (step) dialog = <ShopRentDialog item={item} step={step} balance={balanceShown} notice={notice} onClose={close} />;
  }

  // What the page says behind the dialog, or in its place when there is nothing to rent.
  const said = !open ? (
    <>
      <p>
        {isRentalExecuted(rental) && rental && rentalEndDate(rental) && !hasRentalEnded(rental, now)
          ? `Rented until ${shortDateText(rentalEndDate(rental)!.getTime())}. It is not listed for rent right now.`
          : "This LAND is not listed for rent right now."}{" "}
        <Link to={tokenHref}>See its page</Link>
      </p>
      {/* What stopped the tenant's rental, such as the listing expiring, stays once the page reads it again with no listing to show the dialog on. */}
      {dialog === null && shown.kind === "outcome" && shown.outcome.kind === "failed" ? <p>{shown.outcome.text}</p> : null}
      {dialog === null && (shown.kind === "approved" || shown.kind === "ready") && approved ? <p>{APPROVAL_STAYS}</p> : null}
    </>
  ) : partOfEstate ? (
    <p>It's not possible to rent a parcel that belongs to an Estate. Rent the Estate instead from its page.</p>
  ) : isOwner ? (
    <p>
      This is your LAND. <Link to={tokenHref}>Manage its rental listing</Link>
    </p>
  ) : noParcels ? (
    <p>
      This Estate has no parcels, so there is no land to rent. <Link to={tokenHref}>See its page</Link>
    </p>
  ) : null;

  return (
    <RentBackground result={result} tiles={tiles.data?.tiles ?? null} back={back} said={said}>
      {dialog}
    </RentBackground>
  );
}

const ANOTHER_LAND = "This listing is for another LAND. Reload the page to see it as it is now. Nothing was sent.";

/** The LAND's page behind the rent dialog: its map, its name, its highlights and its details, with what `said` says. */
function RentBackground({ result, tiles, back, said, children }: { result: NftResult; tiles: TilesResult["tiles"] | null; back: ReactNode; said?: ReactNode; children: ReactNode }) {
  return (
    <div className="shop-landtoken shop-landtoken--rent" data-testid="land-rent-page">
      {back}
      <LandTokenMap result={result} tiles={tiles} />
      <div className="shop-landtoken__container">
        <div className="shop-landtoken__info">
          <div className="shop-landtoken__left">
            <h1 className="shop-landtoken__title" id="shop-rent-title">
              Rent {result.nft.name}
            </h1>
            <LandTokenHighlights result={result} tiles={tiles} />
            {said ? (
              <section className="shop-land-box" aria-labelledby="shop-rent-title">
                {said}
              </section>
            ) : null}
          </div>
          <div className="shop-landtoken__right">
            <LandTokenDetails result={result} />
          </div>
        </div>
      </div>
      {children}
    </div>
  );
}

/** What the rent costs besides its price, under the periods. */
function DaoShare({ chainId }: { chainId: number }) {
  return (
    <Alert tone="info" role="note">
      Paid in <ShopManaText network={manaNetworkOf(chainId)} /> on {chainLabel(chainId)}. 2.5% of the rent goes to the DAO.
    </Alert>
  );
}

/** How a wallet's send ended, on the step that sent it, with what can be done next. */
function RentOutcome({
  outcome,
  txUrl,
  onPeriods,
  onRefresh,
}: {
  outcome: Exclude<TxOutcome, { kind: "pending" }>;
  txUrl: string | null;
  onPeriods(): void;
  onRefresh(): void;
}) {
  const failed = outcome.kind === "failed";
  const action =
    failed && !outcome.retry ? (
      <Button size="sm" variant="secondary" onClick={onPeriods}>
        Back to the periods
      </Button>
    ) : outcome.kind === "indexing" ? (
      <Button size="sm" variant="secondary" onClick={onRefresh}>
        Refresh
      </Button>
    ) : undefined;
  return (
    <Alert
      tone={failed ? "error" : "warning"}
      role={failed ? "alert" : "status"}
      control={action}
      action={
        txUrl ? (
          <a href={txUrl} target="_blank" rel="noreferrer">
            View transaction
          </a>
        ) : undefined
      }
    >
      {outcome.text}
    </Alert>
  );
}

/** What a listing is accepted with (`listingTuple`), and its own id: a listing that differs in any of it is another one. */
const listingKey = (r: RentalListing) =>
  JSON.stringify([r.id, r.chainId, r.contractAddress.toLowerCase(), r.tokenId, r.lessor?.toLowerCase() ?? null, r.expiration, r.nonces, r.periods.map((p) => [p.minDays, p.maxDays, p.pricePerDay]), r.signature]);
const sameListing = (a: RentalListing, b: RentalListing) => a === b || listingKey(a) === listingKey(b);
const parcelsKey = (parcels: RentTerms["parcels"]) => (parcels ? parcels.map((p) => `${p.x},${p.y}`).sort().join(" ") : "");
const sameParcels = (a: RentTerms["parcels"], b: RentTerms["parcels"]) => a === b || parcelsKey(a) === parcelsKey(b);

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

/** The LAND or Estate as the rent dialog shows it, with the owner who listed it. */
function rentDialogItem(result: NftResult, lessor: string | null, profile: { name: string; picture: string | null; claimed: boolean | null } | null): ShopRentItem {
  return {
    name: result.nft.name,
    kind: landData(result).kind === "estate" ? "Estate" : "LAND",
    image: result.nft.image,
    owner: lessor ? { name: accountLabel(lessor, profile), picture: profile?.picture ?? undefined } : undefined,
  };
}
