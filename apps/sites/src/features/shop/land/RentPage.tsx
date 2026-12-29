// from: marketplace@f3956826:webapp/src/components/AssetPage/SaleRentActionBox/{SaleRentActionBox,
// PeriodsDropdown/PeriodsDropdown}.tsx, webapp/src/components/Modals/{ConfirmRentModal/ConfirmRentModal,
// RentConfirmedModal/RentConfirmedModal,RentConfirmedModal/CTA/CTA}.tsx, webapp/src/modules/rental/sagas.ts
// (ACCEPT_RENTAL_LISTING)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";

import { Alert, Button, ShopManaText, ShopRentDialog, Spinner, type ShopRentDetails, type ShopRentItem, type ShopRentStep } from "@dcl/one-ui";
import type { ShopClient } from "@shop/api/shop";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { tokenAsset } from "@shop/model/asset";
import { accountLabel, evmAddress, sameAddress, shortAddress } from "@shop/model/address";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { CLEARING_FIRST } from "@shop/market/lib/allowance";
import { parseManaWei, parseTypedMana, typedManaProblem, type ManaWei } from "@shop/model/money";
import type { PurchaseOffer } from "@shop/model/purchase";
import { present, restrictions } from "@shop/payment/rule";
import { presentPayment, presentUnpriced } from "@shop/payment/present";
import { optionStateText } from "@shop/payment/copy";
import { BackLink, LandTokenDetails, LandTokenHighlights, LandTokenMap } from "../detail/components/LandBranch";
import { RentOperator } from "./RentOperator";
import { fetchNftResult, indexOutage, landData, type NftResult } from "@shop/land/api";
import { landCategoryOf, landNetwork } from "@shop/land/contracts";
import { erc20Abi, readContract, rpcReader, TxRevertedError, txHref, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useTxWatch, type TxLook } from "../market/components/useTxWatch";
import { lookAtApproval, lookAtClearing } from "../market/purchase/lookAtPurchase";
import { RELOAD_IF_CANCELLED } from "../market/lib/tx";
import { manaNetworkOf, useShopAccountKind } from "../market/components/kit";
import { reportShopFailure, type ShopAccountKind } from "../market/lib/failureReport";
import { nonceKnown } from "@shop/market/lib/sent";
import { Mana, manaText, mediumDateText, shortDateText } from "./format";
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

/** The steps of the rent dialog that send something: Confirm's Continue (the MANA approval, when one is needed) and Rent. */
type SendingStep = "confirm" | "rent";

type Phase =
  /** `refused`: why an email account's rent didn't open. */
  | { kind: "select"; refused?: string }
  | { kind: "review" }
  /** Another operator being chosen, from Review's Change. */
  | { kind: "operator" }
  /** `note`: about a transaction the account sent, such as an earlier authorization it cleared. */
  | { kind: "confirm"; note?: string; account?: string }
  | { kind: "renting"; account: string; at: SendingStep; stage: RentalTxStage; txHash: string | null }
  /** The MANA approval went through (`txHash`, when this page sent it): the rent is the tenant's to press. */
  | { kind: "approved"; account: string; txHash: string | null }
  /** Nothing left to approve: the rent is the tenant's to press. */
  | { kind: "ready"; account: string }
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
  | { kind: "outcome"; account: string; at: SendingStep; outcome: Exclude<TxOutcome, { kind: "pending" }>; txHash: string | null };

/** What was sent and is still confirming, while the page keeps looking at it. */
const RENTAL_STILL_PENDING = "Your rental was sent, and the network hasn't confirmed it yet. We'll keep checking here. You can also leave: it goes on either way.";
const RENTAL_DROPPED = "Your rental was cancelled or replaced in your wallet. Nothing was rented.";
const RENT_APPROVAL_DROPPED = "Your MANA approval was cancelled or replaced in your wallet, so nothing was rented. Try again to send a new one.";
const RENT_ALLOWANCE_CLEARED = "Your earlier MANA authorization was cleared. Continue to finish your rental: your wallet will ask for the new one first.";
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
  // The tenant's confirmation of a rental (`@shop/model/review`): begun on Confirm, ended on cancel and when the page goes.
  const rentAttempts = useReviewAttempts();
  const accountKind = useShopAccountKind();
  const location = useLocation();
  const navigate = useNavigate();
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
  // Who the tenant named as the LAND's operator from Review's Change, for the account that named it.
  const [operatorFor, setOperatorFor] = useState<{ account: string; operator: string } | null>(null);
  // The total, typed again on Confirm.
  const [typed, setTyped] = useState("");
  // The listing and period a wallet's rent was last sent with: what the account started stays on screen with them, whatever
  // the page reads since.
  // `approved`: its MANA approval went through, so what stops the rental says the authorization stays.
  const [sentWith, setSentWith] = useState<{ rental: RentalListing; periodIndex: number; approved: boolean } | null>(null);
  const pick = (index: number) => {
    setPeriodIndex(index);
    setTyped("");
    setPhase({ kind: "select" });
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
  useEffect(() => {
    if (wallet.revision !== seenRevision.current) {
      seenRevision.current = wallet.revision;
      setRevalidation("checking");
      // What the tenant chose for the wallet before is chosen again: the listing is read again for this one. What an account
      // sent (an approval that went through, an authorization it cleared) stays that account's.
      setPhase((p) => (p.kind === "review" || p.kind === "operator" || (p.kind === "confirm" && p.account === undefined) ? { kind: "select" } : p));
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
  // The owner who listed it, as the dialog names them.
  const lessor = asset.data?.rental?.lessor ?? asset.data?.nft.owner ?? null;
  const { profile: lessorProfile } = useCreatorProfile(lessor);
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
      const at = rented ? "rent" : "confirm";
      if (end === "dropped") setPhase({ kind: "outcome", account, at, outcome: { kind: "failed", text: rented ? RENTAL_DROPPED : RENT_APPROVAL_DROPPED, retry: true }, txHash: null });
      else if (end === "reverted") setPhase({ kind: "outcome", account, at, outcome: REVERTED, txHash: rented ? txHash : null });
      else if (rented) {
        // Read again, so the end shown is the rental's own once the index has it.
        asset.reload();
        setPhase({ kind: "done", account, rental: rented, txHash, days, since });
      }
      else {
        // The rental itself is the tenant's to press: the LAND may have changed while the approval confirmed. After a
        // clearing, the approval is still to come, from Confirm.
        taken.reload();
        if (!clears) setSentWith((sent) => (sent ? { ...sent, approved: true } : sent));
        setPhase(clears ? { kind: "confirm", account, note: RENT_ALLOWANCE_CLEARED } : { kind: "approved", account, txHash });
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
  const close = () => {
    rentAttempts.end();
    navigate(tokenHref);
  };

  // What an account started (its rent on its way, how it ended, a note about it, the LAND rented) is shown to that account
  // only: another signed in sees the page, and any rent of its own the page opens, as on a reload. The watch above keeps
  // following the first one's transaction, which that account finds when it comes back, until the other picks a period or
  // rents: that replaces the phase, and the first then finds the page as on a reload.
  const shown: Phase = "account" in phase && phase.account !== undefined && phase.account !== wallet.account ? { kind: "select" } : phase;
  const shownPending = shown.kind === "pending" ? shown : null;
  // What the account sent, or is about to send, stays in the dialog whatever the listing reads since.
  const started = shown.kind === "renting" || shown.kind === "pending" || shown.kind === "outcome" || shown.kind === "approved" || shown.kind === "ready";
  const done = shown.kind === "done" ? shown : null;
  const item = rentDialogItem(result, lessor, lessorProfile);

  if (done) {
    // The rental's own end, once the index has it (the one this account rented, as read since); until then the days it was
    // sent for, from when it was sent.
    const executed = [done.rental, rental].find((r) => !!r && isRentalExecuted(r) && r.id === done.rental?.id && sameAddress(r.tenant, done.account));
    const end =
      (executed && rentalEndDate(executed)) ?? new Date((done.since ?? now) + (done.days ?? rental?.periods[periodIndex ?? 0]?.maxDays ?? 0) * DAY_MS);
    return (
      <RentBackground result={result} tiles={tiles.data?.tiles ?? null} back={back}>
        <ShopRentDialog
          item={item}
          step={{
            kind: "rented",
            until: mediumDateText(end.getTime()),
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
  const offer = rental ? rentalOffer(rental, periodIndex, wallet.session, now) : null;
  const period = rental && periodIndex !== null ? rental.periods[periodIndex]! : null;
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
  const canRent = rentable && !notTaken && periodIndex !== null && wallet.session.kind === "web3" && !!wallet.signer && !wrongNetwork && manaOption?.state.kind === "ready" && revalidation !== "checking";
  const byWallet = wallet.session.kind === "web3" && !byEmail;
  // Who will deploy to the LAND while it is rented: the tenant, unless Review's Change named another for this account. Shown
  // while the wallet is on another account too, which renting refuses.
  const operator = wallet.account ? (operatorFor && sameAddress(operatorFor.account, wallet.account) ? operatorFor.operator : wallet.account.toLowerCase()) : null;
  // What the dialog's steps show: once the account sent something, the listing and period it sent it with.
  const stepPeriod = started && sentWith ? (sentWith.rental.periods[sentWith.periodIndex] ?? null) : period;
  const stepTotal = stepPeriod ? pricePerRent(stepPeriod) : null;
  const details: ShopRentDetails | null =
    stepPeriod && stepTotal !== null && operator
      ? {
          period: `${stepPeriod.maxDays} ${stepPeriod.maxDays === 1 ? "day" : "days"} · until ${shortDateText(now + stepPeriod.maxDays * DAY_MS)}`,
          total: manaText(stepTotal),
          operator: sameAddress(operator, wallet.account) ? `You · ${shortAddress(operator)}` : shortAddress(operator),
        }
      : null;

  // A wallet's rent: Confirm's Continue reads everything and sends the MANA approval when one is needed, and stops before the
  // rental; Rent reads everything again and sends the rental.
  const send = async (at: SendingStep) => {
    if (!rental || periodIndex === null || !wallet.provider || !wallet.signer || !operator || !sameAddress(wallet.signer, wallet.account)) return;
    const provider = wallet.provider;
    const tenant = wallet.signer;
    const sentAs = accountKind;
    const period = rental.periods[periodIndex]!;
    let hash: string | null = null;
    let since: number | null = null;
    const approvedBefore = at === "rent" && !!sentWith?.approved && sentWith.rental.id === rental.id && sentWith.periodIndex === periodIndex;
    setSentWith({ rental, periodIndex, approved: approvedBefore });
    setPhase({ kind: "renting", account: tenant, at, stage: "checking", txHash: null });
    const input = {
      provider,
      review: rentAttempts.begin(),
      account: tenant,
      asset: { chainId, contractAddress, tokenId, openRentalId: result.nft.openRentalId ?? rental.id },
      rental,
      periodIndex,
      operator,
      agreedWei: pricePerRent(period),
      approvedBefore,
      parcels: d.kind === "estate" ? d.parcels : undefined,
      client: props.client,
      reader: props.reader,
      poll: props.timing?.poll,
      wait: props.timing?.wait,
      onSubmitted: (h: string) => {
        hash = h;
        since = (props.now ?? Date.now)();
      },
      onStage: (stage: RentalTxStage, h?: string) => setPhase({ kind: "renting", account: tenant, at, stage, txHash: h ?? hash }),
    };
    try {
      if (at === "confirm") {
        const ready = await acceptRentalListing({ ...input, stopBeforeRent: true });
        if (ready.approval) setSentWith((sent) => (sent ? { ...sent, approved: true } : sent));
        return setPhase(ready.approval ? { kind: "approved", account: tenant, txHash: ready.approval } : { kind: "ready", account: tenant });
      }
      const out = await acceptRentalListing(input);
      setPhase({ kind: "done", account: tenant, rental: out.rental, txHash: out.txHash, days: period.maxDays, since });
    } catch (e) {
      // What the page shows no longer holds: it is read again, so it doesn't offer the same rental.
      if (e instanceof RentalUnavailableError) {
        taken.reload();
        asset.reload();
      }
      const outcome = txOutcome(e);
      // A rental that confirmed while the index lags is not a failure, and one still confirming is reported once the watch
      // sees it end without confirming.
      if (outcome.kind !== "indexing" && outcome.kind !== "pending") void reportShopFailure({ flow: "rent_land", error: e, chainId, account: sentAs });
      if (outcome.kind !== "pending") return setPhase({ kind: "outcome", account: tenant, at, outcome, txHash: hash });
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

  const outcomeAt = (at: SendingStep) =>
    shown.kind === "outcome" && shown.at === at ? (
      <RentOutcome
        key="outcome"
        outcome={shown.outcome}
        txUrl={shown.txHash ? txHref(chainId, shown.txHash) : null}
        onTryAgain={() => setPhase(at === "confirm" ? { kind: "confirm" } : { kind: "ready", account: shown.account })}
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
  const cant = rentable && notTaken && (!started || shown.kind === "outcome") && !renting;
  if (cant) {
    dialog = <ShopRentDialog item={item} step={{ kind: "cant", reason: shown.kind === "outcome" && shown.outcome.kind === "failed" ? shown.outcome.text : NOT_TAKEN }} onClose={close} />;
  } else if (byEmail && renting && rentingFor) {
    dialog = (
      <EthereumRent
        rent={renting}
        item={rentItem(result)}
        shown={"kind" in renting ? undefined : item}
        now={now}
        onBack={() => endRent(rentingFor)}
        onRented={(txUrl, days, since) => {
          endRent(rentingFor);
          setPhase({ kind: "done", account: rentingFor.account, rental: rental ?? ("rental" in renting ? renting.rental : null), txHash: null, txUrl, days, since });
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
  } else if (byWallet && (started ? !!sentWith : !!rental && rentable)) {
    let step: ShopRentStep | null = null;
    let notice: ReactNode = undefined;
    if (shown.kind === "operator" && wallet.signer) {
      const tenant = wallet.signer;
      dialog = (
        <RentOperator
          account={tenant}
          subject={result.nft.name}
          onContinue={(chosen) => {
            setOperatorFor({ account: tenant, operator: chosen });
            setPhase({ kind: "review" });
          }}
          onClose={() => setPhase({ kind: "review" })}
        />
      );
    } else if (shown.kind === "review" && details) {
      step = { kind: "review", details: { ...details, onChangeOperator: () => setPhase({ kind: "operator" }) }, canContinue: canRent, onContinue: () => setPhase({ kind: "confirm" }), onBack: () => setPhase({ kind: "select" }) };
      notice = notices();
    } else if ((shown.kind === "confirm" || (shown.kind === "renting" && shown.at === "confirm") || (shown.kind === "outcome" && shown.at === "confirm")) && details && stepTotal !== null) {
      step = {
        kind: "confirm",
        details,
        typed,
        onTyped: setTyped,
        typedError: typedManaProblem(typed),
        canContinue: canRent && shown.kind === "confirm" && parseTypedMana(typed) === total,
        onContinue: () => void send("confirm"),
        busy: shown.kind === "renting" ? STAGE_TEXT[shown.stage] : undefined,
        onBack: () => {
          rentAttempts.end();
          setPhase({ kind: "review" });
        },
      };
      notice = notices(
        shown.kind === "confirm" && shown.note ? (
          <Alert key="note" tone="info" role="status">
            {shown.note}
          </Alert>
        ) : null,
        outcomeAt("confirm"),
      );
    } else if ((shown.kind === "approved" || (shownPending && !shownPending.rented)) && stepTotal !== null) {
      const txHash = shown.kind === "approved" ? shown.txHash : shownPending!.txHash;
      const account = shown.kind === "approved" ? shown.account : shownPending!.account;
      step = {
        kind: "approval",
        total: manaText(stepTotal),
        balance: balance.data != null ? manaText(balance.data) : undefined,
        confirmed: shown.kind === "approved",
        txHref: txHash ? txHref(chainId, txHash) : undefined,
        onContinue: () => setPhase({ kind: "ready", account }),
        onBack: () => setPhase({ kind: "confirm" }),
      };
      notice = notices(
        shownPending && !nonceKnown(shownPending.txHash) ? (
          <Alert key="reload" tone="info" role="note">
            {RELOAD_IF_CANCELLED.trim()}
          </Alert>
        ) : null,
      );
    } else if ((shown.kind === "ready" || (shown.kind === "renting" && shown.at === "rent") || (shown.kind === "outcome" && shown.at === "rent") || (shownPending && shownPending.rented)) && details && stepPeriod) {
      step = {
        kind: "rent",
        details,
        days: stepPeriod.maxDays,
        busy: shown.kind === "renting" ? STAGE_TEXT[shown.stage] : undefined,
        sent: !!shownPending,
        canRent: canRent && shown.kind === "ready",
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
      notice = notices(<DaoShare key="dao" chainId={chainId} />);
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
    </>
  ) : partOfEstate ? (
    <p>It's not possible to rent a parcel that belongs to an Estate. Rent the Estate instead from its page.</p>
  ) : isOwner ? (
    <p>
      This is your LAND. <Link to={`${tokenHref}/manage`}>Manage its rental listing</Link>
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
  onTryAgain,
  onPeriods,
  onRefresh,
}: {
  outcome: Exclude<TxOutcome, { kind: "pending" }>;
  txUrl: string | null;
  onTryAgain(): void;
  onPeriods(): void;
  onRefresh(): void;
}) {
  const failed = outcome.kind === "failed";
  const action =
    outcome.kind === "declined" || (failed && outcome.retry && !txUrl) ? (
      <Button size="sm" variant="secondary" onClick={onTryAgain}>
        Try again
      </Button>
    ) : failed && !outcome.retry ? (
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
