// from: marketplace@f3956826:webapp/src/components/ManageAssetPage/{ManageAssetPage,Sell/Sell,Rent/Rent,
// IconButton/IconButton}.tsx, webapp/src/components/LandLockedPopup/LandLockedPopup.tsx,
// catalyrst-v2 ui3/src/marketplace/pages/MkManageAssetPage.tsx (moved here)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@dcl/one-ui";
import type { NftResult } from "@catalyst-api/market/NftResult";
import type { ShopClient } from "@shop/api/shop";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { sameAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol } from "@shop/model/chain";
import { fetchNftResult, indexOutage, landData } from "@shop/land/api";
import { landCategoryOf } from "@shop/land/contracts";
import { dateText, epochMs, Mana, relativeText } from "./format";
import {
  EstateParcels,
  EstateUpgradeWarning,
  LandDetails,
  LandHighlights,
  LandMapPreview,
  RentalHistory,
} from "./LandSections";
import RentalListingModal from "./RentalListingModal";
import SignInGate from "./SignInGate";
import EthereumRentalAction from "./EthereumRentalAction";
import RentOnEthereum from "./RentOnEthereum";
import RentalTxModal, { type RentalTxKind } from "./RentalTxModal";
import { refreshRentalListing, waitUntilClaimed, waitUntilRentalCloses } from "./rentals";
import { dropSentRental, keepSentRental, useSentRental, type SentRental } from "./sentRentals";
import { REVERTED } from "./txText";
import { TxRevertedError, txHref } from "@dcl/one-ui/apps/shop/land/evm";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { REPORTED_LINE, useReportedToken } from "../detail/reportedToken";
import { useShopAccountKind } from "../market/components/kit";
import { lookAtReceipt, useTxWatch } from "../market/components/useTxWatch";
import { useTradesOnEthereum } from "../market/emailTrading";
import { reportShopFailure } from "../market/lib/failureReport";
import {
  canBeClaimed,
  hasRentalEnded,
  isHeldByRentals,
  isLandLocked,
  isOwnedBy,
  isRentalCancelled,
  isRentalExecuted,
  isRentalOpen,
  maxPriceOfPeriods,
  rentalEndDate,
  sortPeriods,
  type RentalListing,
} from "@shop/land/rentalTerms";
import { fetchTiles, type TilesResult } from "./tiles";
import { useLandWallet } from "./useLandWallet";
import { useResource } from "./useResource";
import "./land.css";
import "./landgate.css";

function ManageSignIn({ onSignIn }: { onSignIn?: () => void }) {
  return (
    <div className="shop-land-gate">
      <SignInGate onSignIn={onSignIn} />
    </div>
  );
}

export const CREATOR_HUB_HREF = "/download/creator-hub";

export type ManageAssetProps = {
  client?: ShopClient;
  loadTiles?: (signal: AbortSignal) => Promise<TilesResult>;
  contractAddress?: string;
  tokenId?: string;
  now?: () => number;
  timing?: { poll?: { retries?: number; delayMs?: number }; wait?: { pollMs?: number; timeoutMs?: number }; watchMs?: number; rereadMs?: number };
};

/** `rental` and `openRentalId` as they were when it opened, which the page's reads don't change under it. */
type Dialog = ({ kind: "list"; again: boolean; rental: RentalListing | null } | { kind: RentalTxKind; rental: RentalListing }) & { openRentalId: string | null };

/** What was sent for the rental this LAND shows, until it shows it: acting on it again would pay a second network fee. */
function awaited(sent: SentRental, { nft, rental }: NftResult, account: string, now: number): SentRental | null {
  if (!rental) return null;
  return (sent.kind === "claim" ? canBeClaimed(account, rental, nft, now) : isRentalOpen(rental)) ? sent : null;
}

/** Whether this LAND shows what was sent for its rental as done, whoever is looking. */
function isDone(sent: SentRental, { nft, rental }: NftResult): boolean {
  return sent.kind === "claim" ? sameAddress(nft.owner, sent.rental.lessor) : !isRentalOpen(rental);
}

/** How often the page reads the LAND again while it waits for what was sent. */
const REREAD_MS = 30_000;

export default function ManageAsset(props: ManageAssetProps) {
  const params = useParams();
  const contractAddress = (props.contractAddress ?? params.contractAddress ?? "").toLowerCase();
  const tokenId = props.tokenId ?? params.tokenId ?? "";
  const wallet = useLandWallet();
  const asset = useResource((signal) => fetchNftResult(contractAddress, tokenId, { client: props.client ?? shopClient(), signal }), [contractAddress, tokenId, props.client, wallet.revision]);
  const land = useMemo(() => landCategoryOf(contractAddress), [contractAddress]);
  const tiles = useResource<TilesResult>(land ? (signal) => (props.loadTiles ? props.loadTiles(signal) : fetchTiles({ signal })) : null, [!!land]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const dialogOpener = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // What an email account does from its own address: `rental` as it was when it opened, which the page's reads don't change.
  const [byEmail, setByEmail] = useState<{ kind: RentalTxKind; rental: RentalListing } | null>(null);
  const [renting, setRenting] = useState(false);
  const sendsHere = useSendsOnEthereum(asset.data?.nft);
  const tradesHere = useTradesOnEthereum(asset.data?.nft ?? null);
  const accountKind = useShopAccountKind();
  // The node refuses to sell or rent out a reported token; taking a listing down, claiming it back and transferring it stay.
  const reported = useReportedToken(asset.data?.nft ?? null);
  const now = (props.now ?? Date.now)();
  const canTransact = !!wallet.provider && !!wallet.signer;
  // A dialog goes with its wallet, and doesn't come back by itself: a new one wouldn't know what that one sent.
  useEffect(() => {
    if (!canTransact) setDialog(null);
  }, [canTransact]);
  const sent = useSentRental(asset.data?.rental?.id);
  const waiting = land && sent && asset.data && wallet.account ? awaited(sent, asset.data, wallet.account, now) : null;
  // Shown as done, it is let go: a rental listed again before its claim keeps its id, and is claimed again later.
  useEffect(() => {
    if (sent && asset.data && isDone(sent, asset.data)) dropSentRental(sent.rental.id, sent.txHash);
  }, [sent, asset.data]);
  // The wallet sent it from a dialog that was left, while another one is open to send it again.
  const sentElsewhere = !!waiting && !!dialog && waiting.from !== dialog;
  useEffect(() => {
    if (sentElsewhere) setDialog(null);
  }, [sentElsewhere]);
  // The dialog watches its own while it is open.
  useTxWatch(
    waiting && !dialog ? waiting.txHash : null,
    () => lookAtReceipt(asset.data!.nft.chainId, waiting!.txHash),
    (end) => {
      if (!waiting || !asset.data) return;
      if (end === "confirmed") return settled(waiting);
      dropSentRental(waiting.rental.id, waiting.txHash);
      setNotice(REVERTED.text);
      void reportShopFailure({ flow: waiting.kind === "claim" ? "claim_land" : "remove_land_rental", error: new TxRevertedError(waiting.txHash), chainId: asset.data.nft.chainId, account: accountKind });
    },
    props.timing?.watchMs,
  );
  // The listing shows what the chain did once the node read it: asked for as it ends, and shown as it is known.
  const settled = ({ kind, rental: of }: { kind: RentalTxKind; rental: RentalListing }) =>
    void (kind === "claim" ? waitUntilClaimed(of, asset.data!.nft, { client: props.client, ...props.timing?.poll }) : waitUntilRentalCloses(of.id, { client: props.client, ...props.timing?.poll })).then(asset.reload, asset.reload);
  // One the wallet sent again with another fee has no receipt under its first hash, and the node can take long to read one
  // that confirmed: the LAND itself says it.
  const waitingId = waiting && !dialog ? waiting.rental.id : null;
  const rereadMs = props.timing?.rereadMs ?? REREAD_MS;
  const { reload } = asset;
  useEffect(() => {
    if (waitingId === null) return;
    const timer = setInterval(() => {
      if (!document.hidden) refreshRentalListing(waitingId, { client: props.client }).then(reload, () => {});
    }, rereadMs);
    return () => clearInterval(timer);
  }, [waitingId, rereadMs, props.client, reload]);

  const tokenHref = `/shop/token/${contractAddress}/${tokenId}`;

  if (land && !wallet.account) return <ManageSignIn onSignIn={wallet.host?.onSignIn} />;
  if (asset.status === "loading" && !asset.data) {
    return (
      <div className="shop-land-page" aria-busy="true">
        <p role="status">Loading…</p>
      </div>
    );
  }
  // Read again while it shows, a failure keeps what it shows: a dialog over it may be sending.
  const shown = asset.data?.nft;
  if (asset.status === "error" && !(shown?.tokenId === tokenId && shown.contractAddress.toLowerCase() === contractAddress)) {
    const outage = indexOutage(asset.error);
    return (
      <div className="shop-land-page">
        <div className={`shop-land-note ${outage ? "shop-land-note--warn" : "shop-land-note--error"}`} role="alert">
          <p>{outage ? `This asset cannot be shown right now: ${outage.message}` : "This asset could not be loaded."}</p>
          <Button size="sm" variant="secondary" onClick={asset.reload}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  const result = asset.data;
  if (!result) {
    return (
      <div className="shop-land-page">
        <p className="shop-land-page__sub">Not found…</p>
      </div>
    );
  }

  if (!land) return <NonLandManage result={result} tokenHref={tokenHref} reported={reported} />;

  const owner = { chainId: result.nft.chainId, contractAddress, tokenId, owner: result.nft.owner };
  const account = wallet.account;
  // A LAND back in its account after its rental ended was claimed: the rental can show as claimed a moment later.
  const claimedBack = isRentalExecuted(result.rental) && !!result.rental && hasRentalEnded(result.rental, now) && sameAddress(owner.owner, account);
  const rental = claimedBack ? null : result.rental;
  if (!account) return <ManageSignIn onSignIn={wallet.host?.onSignIn} />;
  // No rental says whose it is: one claimed back shows as claimed a moment before the LAND shows back in its account.
  if (!rental && isHeldByRentals(owner)) {
    return (
      <div className="shop-land-page">
        <div className="shop-land-note" role="status">
          <p>{result.nft.name} is still in the Rentals contract. If you just claimed it back, it can take a few minutes to show here.</p>
          <Button size="sm" variant="secondary" onClick={asset.reload}>
            Check again
          </Button>
          <Link to={tokenHref}>View {result.nft.name}</Link>
        </div>
      </div>
    );
  }
  if (!isOwnedBy(owner, account, rental)) {
    return (
      <div className="shop-land-page">
        <div className="shop-land-note shop-land-note--error" role="alert">
          <p>You are not the owner of {result.nft.name}, so you cannot manage it.</p>
          <Link to={tokenHref}>View {result.nft.name}</Link>
        </div>
      </div>
    );
  }

  const locked = rental ? isLandLocked(account, rental, owner, now) : false;
  const claimable = rental ? canBeClaimed(account, rental, owner, now) : false;
  const listAgain = !!rental && claimable && !isRentalOpen(rental);
  const d = landData(result);
  const assetWord = d.kind === "estate" ? "Estate" : "Parcel";
  const chainId = result.nft.chainId;
  const openRentalId = result.nft.openRentalId;
  const wrongNetwork = canTransact && !wallet.onChain(chainId);
  const order = result.order && result.order.status === "open" ? result.order : null;

  const openDialog = (next: Dialog, opener: HTMLButtonElement) => {
    dialogOpener.current = opener;
    setNotice(null);
    setDialog(next);
  };
  const openByEmail = (next: { kind: RentalTxKind; rental: RentalListing }) => {
    setNotice(null);
    setByEmail(next);
  };
  const sendingFrom = (from: Dialog, kind: RentalTxKind, of: RentalListing) => ({
    onSent: (txHash: string) => keepSentRental({ kind, rental: of, txHash, from }),
    onReverted: (txHash: string) => dropSentRental(of.id, txHash),
  });
  const finished = (text: string, { reads = true } = {}) => {
    setDialog(null);
    setByEmail(null);
    setRenting(false);
    setNotice(text);
    if (reads) asset.reload();
  };

  // An email account takes down only a signed listing: the older marketplace's isn't sent from here.
  const olderSale = sendsHere && !!order && !order.tradeId;

  // A dialog that stopped may have found the LAND isn't as this page shows it.
  const closed = () => {
    setByEmail(null);
    setRenting(false);
    asset.reload();
  };

  const dismissed = () => {
    setDialog(null);
    asset.reload();
    // One the wallet sent again with another fee has no receipt under its first hash: the listing says it.
    if (waiting) settled(waiting);
  };

  return (
    <div className="shop-land-page shop-land-manage">
      <Link className="shop-land-back" to={tokenHref}>
        ← Back to {result.nft.name}
      </Link>

      {asset.status === "error" ? (
        <div className="shop-land-note shop-land-note--warn" role="alert">
          <p>We couldn&apos;t update this page, so it may show old details.</p>
          <Button size="sm" variant="secondary" onClick={asset.reload}>
            Try again
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div className="shop-land-note" role="status">
          <p>{notice}</p>
        </div>
      ) : null}

      {waiting && !dialog && !notice ? (
        <div className="shop-land-note" role="status">
          <p>
            Your {waiting.kind === "claim" ? "claim" : "listing's removal"} was sent, and this page doesn&apos;t show it yet. If you cancelled it in your wallet, reload the page to try again.
          </p>
          <Button size="sm" variant="secondary" href={txHref(chainId, waiting.txHash)} target="_blank" rel="noreferrer">
            View transaction
          </Button>
        </div>
      ) : null}

      {tradesHere ? null : sendsHere ? (
        <div className="shop-land-note" role="note">
          <p>
            You can claim your {assetWord.toLowerCase()} back and remove its rental listing from this account. Listing it for rent or for sale needs a web3 wallet.
          </p>
        </div>
      ) : !canTransact ? (
        <div className="shop-land-note shop-land-note--warn" role="note">
          <p>
            Listing, renting out, claiming and transferring LAND are {chainLabel(chainId)} transactions: they need a web3 wallet for {account} with some{" "}
            {gasTokenSymbol(chainId)} to pay the network fees.
          </p>
          {wallet.host?.onConnectWallet ? (
            <Button size="sm" onClick={() => wallet.host?.onConnectWallet?.()}>
              Connect the wallet
            </Button>
          ) : null}
        </div>
      ) : wrongNetwork ? (
        <div className="shop-land-note shop-land-note--warn" role="status">
          <p>
            Your wallet is on {wallet.chainId ? chainLabel(wallet.chainId) : "another network"}. Managing this {assetWord.toLowerCase()} runs on {chainLabel(chainId)}.
          </p>
          <Button size="sm" variant="secondary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(chainId)}>
            {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(chainId)}`}
          </Button>
        </div>
      ) : null}

      {reported ? <ReportedNote /> : null}

      <div className="shop-land-detail">
        <div className="shop-land-detail__aside">
          <LandMapPreview result={result} tiles={tiles.data?.tiles ?? null} />
          <section className="shop-land-box" aria-labelledby="shop-land-builder">
            <h3 id="shop-land-builder">Scenes and permissions</h3>
            <p className="shop-land-page__sub">
              Deploy scenes, grant operator permissions and point a NAME to this LAND from the Creator Hub.
            </p>
            <div className="shop-land-actions">
              <Button size="md" href={CREATOR_HUB_HREF} aria-disabled={locked || undefined} onClick={(e) => locked && e.preventDefault()}>
                Open in Creator Hub
              </Button>
            </div>
            {locked ? <p className="shop-land-page__sub">This action is locked until the rent has finished and the {assetWord.toLowerCase()} has been claimed back.</p> : null}
          </section>
          <LandHighlights result={result} tiles={tiles.data?.tiles ?? null} />
          <LandDetails result={result} rental={rental} />
        </div>

        <div className="shop-land-detail__main">
          <EstateUpgradeWarning result={result} listingCreatedAt={order?.createdAt} isOwnListing />
          <section className="shop-land-box" aria-labelledby="shop-land-title">
            <div className="shop-land-box__head">
              <h1 id="shop-land-title">{result.nft.name}</h1>
              {locked ? (
                <Button size="md" variant="secondary" disabled title={`Locked until the rent has finished and the ${assetWord.toLowerCase()} has been claimed back.`}>
                  Transfer
                </Button>
              ) : (
                <Button size="md" variant="secondary" href={`${tokenHref}/transfer`}>
                  Transfer
                </Button>
              )}
            </div>
            {d.kind === "estate" || d.kind === "parcel" ? <p className="shop-land-page__sub">{d.description || "No description"}</p> : null}
          </section>

          {reported && !order ? null : (
            <section className="shop-land-box" aria-labelledby="shop-land-sell">
              <div className="shop-land-box__head">
                <h2 id="shop-land-sell">{order ? "Selling" : "Sell"}</h2>
                {olderSale && !locked ? null : (sendsHere || reported) && order && !locked ? (
                  <Button size="sm" variant="secondary" href={`${tokenHref}/cancel`}>
                    Remove listing
                  </Button>
                ) : locked || (sendsHere && !tradesHere) ? (
                  <Button size="sm" disabled title={locked ? `Locked until the rent has finished and the ${assetWord.toLowerCase()} has been claimed back.` : "Listing it for sale needs a web3 wallet."}>
                    {order ? "Edit listing" : "List for sale"}
                  </Button>
                ) : (
                  <Button size="sm" href={`${tokenHref}/sell`}>
                    {order ? "Edit listing" : "List for sale"}
                  </Button>
                )}
              </div>
              {order ? (
                <div className="shop-land-box__cols">
                  <div className="shop-land-box__col">
                    <span>Price</span>
                    <Mana wei={order.price} />
                  </div>
                  <div className="shop-land-box__col">
                    <span>Expiration date</span>
                    <span>{dateText(epochMs(order.expiresAt))}</span>
                  </div>
                </div>
              ) : null}
              {olderSale ? <p className="shop-land-page__sub">It&apos;s on sale with an older kind of listing, so it can&apos;t be removed from this account.</p> : null}
            </section>
          )}

          {reported && !rental ? null : (
            <RentBox
              rental={rental}
              earlier={isRentalOpen(rental) && !sameAddress(rental?.lessor, account)}
              assetWord={assetWord}
              claimable={claimable}
              now={now}
              tokenHref={tokenHref}
              disabled={!!waiting || (!sendsHere && (!canTransact || wrongNetwork))}
              onRemove={
                sendsHere
                  ? () => rental && openByEmail({ kind: "remove", rental })
                  : reported
                    ? (event) => rental && openDialog({ kind: "remove", rental, openRentalId }, event.currentTarget)
                    : undefined
              }
              removeDisabled={!sendsHere && (!!waiting || !canTransact || wrongNetwork)}
              lists={!reported && (!sendsHere || tradesHere)}
              onList={(event) => {
                if (!sendsHere) return openDialog({ kind: "list", again: listAgain, rental: isRentalOpen(rental) || listAgain ? rental : null, openRentalId }, event.currentTarget);
                setNotice(null);
                setRenting(true);
              }}
              onClaim={(event) => rental && (sendsHere ? openByEmail({ kind: "claim", rental }) : openDialog({ kind: "claim", rental, openRentalId }, event.currentTarget))}
            />
          )}

          {d.kind === "estate" ? <EstateParcels parcels={d.parcels} total={d.size} /> : null}
          <RentalHistory contractAddress={contractAddress} tokenId={tokenId} client={props.client} />
        </div>
      </div>

      {renting ? (
        <RentOnEthereum
          asset={{ chainId, contractAddress, tokenId, name: result.nft.name, image: result.nft.image, category: d.kind === "estate" ? "estate" : "parcel" }}
          empty={d.kind === "estate" && d.size === 0}
          held={isHeldByRentals(owner)}
          reported={reported}
          client={props.client}
          onClose={(listed) => (listed ? finished(`${result.nft.name} is listed for rent.`) : closed())}
        />
      ) : null}

      {byEmail ? (
        <EthereumRentalAction
          kind={byEmail.kind}
          asset={{ chainId, contractAddress, tokenId, name: result.nft.name, image: result.nft.image, category: d.kind === "estate" ? "estate" : "parcel" }}
          rental={byEmail.rental}
          onEnded={() => settled(byEmail)}
          onClose={(ended) => {
            if (!ended) return closed();
            // A claim is read once the node shows all of it (`settled`): before, the LAND would seem to be nobody's.
            if (byEmail.kind === "claim") finished(`${result.nft.name} is back in your account.`, { reads: false });
            else finished("The rental listing was removed.");
          }}
        />
      ) : null}

      {dialog && wallet.provider && wallet.signer ? (
        dialog.kind === "list" ? (
          <RentalListingModal
            asset={{ chainId, contractAddress, tokenId, openRentalId: dialog.openRentalId, name: result.nft.name, image: result.nft.image }}
            rental={dialog.rental}
            listForRentAgain={dialog.again}
            reported={reported}
            account={wallet.signer}
            provider={wallet.provider}
            client={props.client}
            returnFocusRef={dialogOpener}
            timing={props.timing}
            onClose={dismissed}
            onRemove={() => dialog.rental && setDialog({ kind: "remove", rental: dialog.rental, openRentalId: dialog.openRentalId })}
            {...(dialog.rental ? sendingFrom(dialog, "remove", dialog.rental) : {})}
            onDone={() => finished(`${result.nft.name} is listed for rent.`)}
          />
        ) : (
          <RentalTxModal
            kind={dialog.kind}
            asset={{ chainId, contractAddress, tokenId, openRentalId: dialog.openRentalId, category: d.kind === "estate" ? "estate" : "parcel", name: result.nft.name, image: result.nft.image }}
            rental={dialog.rental}
            {...sendingFrom(dialog, dialog.kind, dialog.rental)}
            account={wallet.signer}
            provider={wallet.provider}
            client={props.client}
            returnFocusRef={dialogOpener}
            timing={props.timing}
            onClose={dismissed}
            onDone={() => finished(dialog.kind === "claim" ? `${result.nft.name} is back in your wallet.` : "The rental listing was removed.")}
          />
        )
      ) : null}
    </div>
  );
}

function RentBox({
  rental,
  earlier,
  assetWord,
  claimable,
  now,
  tokenHref,
  disabled,
  lists,
  onList,
  onClaim,
  onRemove,
  removeDisabled = false,
}: {
  rental: RentalListing | null;
  /** Its open listing is an earlier owner's, which this account can't take down and nobody can rent it from. */
  earlier: boolean;
  assetWord: string;
  claimable: boolean;
  now: number;
  tokenHref: string;
  disabled: boolean;
  /** Whether this account may put it up for rent from here. */
  lists: boolean;
  onList(event: MouseEvent<HTMLButtonElement>): void;
  onClaim(event: MouseEvent<HTMLButtonElement>): void;
  /** Ends an open listing that can't be edited here: an email account's (another price is another listing), or a reported LAND's. */
  onRemove?(event: MouseEvent<HTMLButtonElement>): void;
  removeDisabled?: boolean;
}) {
  const open = isRentalOpen(rental);
  const executed = isRentalExecuted(rental);
  const ended = rental ? hasRentalEnded(rental, now) : false;
  const end = rental ? rentalEndDate(rental) : null;
  const title = rental && !isRentalCancelled(rental) && !(claimable && !open) ? "Renting" : "Rent";
  const periods = rental ? sortPeriods(rental.periods).map((p) => p.minDays).join(" / ") : "";
  return (
    <section className="shop-land-box" aria-labelledby="shop-land-rent">
      <div className="shop-land-box__head">
        <h2 id="shop-land-rent">{title}</h2>
        <div className="shop-land-actions">
          {open ? (
            <Button size="sm" variant="outline" href={tokenHref}>
              View listing
            </Button>
          ) : null}
          {earlier ? null : open && onRemove ? (
            <Button size="sm" variant="secondary" onClick={onRemove} disabled={removeDisabled}>
              Remove listing
            </Button>
          ) : !lists ? null : !rental || (isRentalCancelled(rental) && !claimable) ? (
            <Button size="sm" onClick={onList} disabled={disabled}>
              List for rent
            </Button>
          ) : open ? (
            <Button size="sm" variant="secondary" onClick={onList} disabled={disabled}>
              Edit listing
            </Button>
          ) : null}
        </div>
      </div>
      {earlier ? <p className="shop-land-page__sub">An earlier owner listed it for rent. Nobody can rent it from that listing while it&apos;s yours, and it will stop showing here by itself.</p> : null}
      {rental && executed && !ended && end ? (
        <p>
          Rented until {dateText(end.getTime())} by {rental.tenant}
        </p>
      ) : null}
      {rental && claimable ? (
        <div className="shop-land-note" role="status">
          <p>
            {ended && rental.tenant
              ? `Rented period over! You can claim your ${assetWord.toLowerCase()} back from ${rental.tenant}.`
              : `You have an active listing, but the ${assetWord.toLowerCase()} is still unclaimed. Claim it back to sell or transfer it.`}
          </p>
          <Button size="sm" onClick={onClaim} disabled={disabled}>
            Claim {assetWord}
          </Button>
          {!open && lists ? (
            <Button size="sm" variant="secondary" onClick={onList} disabled={disabled}>
              List for rent again
            </Button>
          ) : null}
        </div>
      ) : null}
      {rental && (open || (!claimable && !isRentalCancelled(rental))) ? (
        <div className="shop-land-box__cols">
          <div className="shop-land-box__col">
            <span>Price</span>
            <Mana wei={maxPriceOfPeriods(rental)} suffix="/day" />
          </div>
          {open ? (
            <>
              <div className="shop-land-box__col">
                <span>Listing expiration date</span>
                <span>{dateText(rental.expiration)}</span>
              </div>
              <div className="shop-land-box__col">
                <span>Rent periods</span>
                <span>{periods} days</span>
              </div>
            </>
          ) : executed && rental.startedAt && end ? (
            <>
              <div className="shop-land-box__col">
                <span>Rent start date</span>
                <span>
                  {relativeText(rental.startedAt, now)} ({dateText(rental.startedAt)})
                </span>
              </div>
              <div className="shop-land-box__col">
                <span>Rent end date</span>
                <span>
                  {relativeText(end.getTime(), now)} ({dateText(end.getTime())})
                </span>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ReportedNote() {
  return (
    <div className="shop-land-note shop-land-note--warn" role="status" data-testid="token-reported">
      <p>{REPORTED_LINE}</p>
    </div>
  );
}

function NonLandManage({ result, tokenHref, reported }: { result: NftResult; tokenHref: string; reported: boolean }) {
  const d = landData(result);
  return (
    <div className="shop-land-page">
      <Link className="shop-land-back" to={tokenHref}>
        ← Back to {result.nft.name}
      </Link>
      {reported ? <ReportedNote /> : null}
      <section className="shop-land-box">
        <h1>{result.nft.name}</h1>
        {d.kind === "name" ? (
          <>
            <p className="shop-land-page__sub">
              A NAME's World, its scenes and the LAND it points to are managed in the Creator Hub. You can {reported ? "" : "sell or "}transfer it from the Shop.
            </p>
            <div className="shop-land-actions">
              <Button size="md" href={CREATOR_HUB_HREF}>
                Open in Creator Hub
              </Button>
              {reported ? null : (
                <Button size="md" variant="secondary" href={`${tokenHref}/sell`}>
                  Sell
                </Button>
              )}
              <Button size="md" variant="secondary" href={`${tokenHref}/transfer`}>
                Transfer
              </Button>
            </div>
          </>
        ) : (
          <div className="shop-land-actions">
            {reported ? null : (
              <Button size="md" href={`${tokenHref}/sell`}>
                Sell
              </Button>
            )}
            <Button size="md" variant="secondary" href={`${tokenHref}/transfer`}>
              Transfer
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
