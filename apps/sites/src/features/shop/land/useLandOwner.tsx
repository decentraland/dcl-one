// from: marketplace@f3956826:webapp/src/components/ManageAssetPage/{ManageAssetPage,Sell/Sell,Rent/Rent,
// IconButton/IconButton}.tsx, webapp/src/components/LandLockedPopup/LandLockedPopup.tsx
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useLocation } from "react-router";

import { Alert, Button, GeneralTransfer } from "@dcl/one-ui";
import { TxRevertedError, txHref } from "@dcl/one-ui/apps/shop/land/evm";
import type { NftResult } from "@catalyst-api/market/NftResult";
import type { ShopClient } from "@shop/api/shop";
import { landData } from "@shop/land/api";
import { isEstateListingAffectedByUpgrade } from "@shop/land/estate";
import { sameAddress, shortAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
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
import { landChainId } from "@/data/lib/shop/land-chain";
import { AccountName } from "../components/AccountName";
import LandLinkButton from "../detail/components/LandLinkButton";
import { DialogBoundary, preloadable } from "../detail/lib/preloadable";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { useShopAccountKind } from "../market/components/kit";
import { lookAtReceipt, useTxWatch } from "../market/components/useTxWatch";
import { useTradesAfterSignIn, useTradesOnEthereum } from "../market/emailTrading";
import { useRented } from "../market/lib/confirmed-sales";
import { reportShopFailure } from "../market/lib/failureReport";
import { useEthereumAfterSignIn } from "../market/signerAway";
import { epochMs, manaText, mediumDateText, periodDays } from "./format";
import { CREATOR_HUB_HREF, MANAGE_HASH, MANAGE_IN_CREATOR_HUB } from "./links";
import type { RentalTxKind } from "./RentalTxModal";
// Not on demand: it shares code with the entry, and the website preview needs the server's build in one file.
import RentOnEthereum from "./RentOnEthereum";
import { refreshRentalListing, waitUntilClaimed, waitUntilRentalCloses } from "./rentals";
import { dropSentRental, keepSentRental, useSentRental, type SentRental } from "./sentRentals";
import { REVERTED } from "./txText";
import { useLandWallet } from "./useLandWallet";

const EthereumRentalAction = preloadable(() => import("./EthereumRentalAction"));
const LandWalletDialog = preloadable(() => import("./LandWalletDialog"));
const RentalListingModal = preloadable(() => import("./RentalListingModal"));
const RentalTxModal = preloadable(() => import("./RentalTxModal"));

export type LandOwnerTiming = { poll?: { retries?: number; delayMs?: number }; wait?: { pollMs?: number; timeoutMs?: number }; watchMs?: number; rereadMs?: number };

/** `rental` and `openRentalId` as they were when it opened, which the page's reads don't change under it. */
type Dialog = ({ kind: "list"; again: boolean; rental: RentalListing | null } | { kind: RentalTxKind; rental: RentalListing }) & { openRentalId: string | null };

/** What the wallet is needed for, where it can't do it yet. */
const WALLET_FOR: Record<Dialog["kind"], string> = { list: "Listing LAND for rent", claim: "Claiming LAND back", remove: "Removing listings" };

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
const NO_ONE = /^0x0*$/i;

type Options = {
  result: NftResult;
  account: string | null;
  reported: boolean;
  /** The last read of the LAND failed, and the page shows what it read before. */
  outdated: boolean;
  /** Reads the LAND again, keeping what the page shows until it answers. */
  reload(): void;
  client?: ShopClient;
  now?: () => number;
  timing?: LandOwnerTiming;
};

export type LandOwner = {
  /** The LAND is this account's, also while the Rentals contract holds it for it. */
  isOwner: boolean;
  /** What the LAND's owner is told about it, over its title. */
  notices: ReactNode;
  /** What they can do with it. */
  actions: ReactNode;
  dialogs: ReactNode;
};

/** The LAND page for its owner: what is going on with it, and everything they can do with it, each in its own dialog. */
export function useLandOwner({ result, account, reported, outdated, reload, client, now: clock = Date.now, timing }: Options): LandOwner {
  const wallet = useLandWallet();
  const { hash } = useLocation();
  const { nft } = result;
  // Its tenant, before the reads have the rental.
  const rentedHere = useRented(nft, account);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  // The one pressed while the wallet can't do it yet: it opens once the wallet can.
  const [blocked, setBlocked] = useState<Dialog | null>(null);
  const dialogOpener = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // What an email account does from its own address: `rental` as it was when it opened, which the page's reads don't change.
  const [byEmail, setByEmail] = useState<{ kind: RentalTxKind; rental: RentalListing } | null>(null);
  const [renting, setRenting] = useState(false);
  // An email account whose signer isn't here sees what it does with it, and each dialog has it sign in again first.
  const sendsLater = useEthereumAfterSignIn() && nft.chainId === landChainId();
  const tradesLater = useTradesAfterSignIn(nft);
  const sendsHere = useSendsOnEthereum(nft) || sendsLater;
  const tradesHere = useTradesOnEthereum(nft) || tradesLater;
  const accountKind = useShopAccountKind();
  const now = clock();
  // Nobody recorded how it signed in: it may be an email account, whatever the wallet here says.
  const signsInAgain = wallet.signInUnknown;
  const canTransact = !!wallet.provider && !!wallet.signer && !signsInAgain;
  const byEmailAccount = wallet.session.kind === "web2";
  const wrongNetwork = canTransact && !wallet.onChain(nft.chainId);
  const walletReady = canTransact && !wrongNetwork;
  useEffect(() => {
    if (!blocked || !walletReady) return;
    setBlocked(null);
    setDialog(blocked);
  }, [blocked, walletReady]);
  // Pressed by the account that was signed in then. After the one above, so that what it opened for another goes too; and
  // only for another one: a button pressed as the page shows opens its dialog before this first runs.
  const pressedBy = useRef(account);
  useEffect(() => {
    if (pressedBy.current === account) return;
    pressedBy.current = account;
    setBlocked(null);
    setDialog(null);
  }, [account]);
  // A dialog goes with its wallet, and doesn't come back by itself: a new one wouldn't know what that one sent.
  useEffect(() => {
    if (!canTransact) setDialog(null);
  }, [canTransact]);
  const sent = useSentRental(result.rental?.id);
  const waiting = sent && account ? awaited(sent, result, account, now) : null;
  // Shown as done, it is let go: a rental listed again before its claim keeps its id, and is claimed again later.
  useEffect(() => {
    if (sent && isDone(sent, result)) dropSentRental(sent.rental.id, sent.txHash);
  }, [sent, result]);
  // The wallet sent it from a dialog that was left, while another one is open to send it again.
  const sentElsewhere = !!waiting && !!dialog && waiting.from !== dialog;
  useEffect(() => {
    if (sentElsewhere) setDialog(null);
  }, [sentElsewhere]);
  const latestReload = useRef(reload);
  latestReload.current = reload;
  // A page that was left reads nothing: the one opened since for the same LAND shows its own read.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => void (shown.current = false);
  }, []);
  const readAgain = () => {
    if (shown.current) latestReload.current();
  };
  // The listing shows what the chain did once the node read it: asked for as it ends, and shown as it is known.
  const settled = ({ kind, rental: of }: { kind: RentalTxKind; rental: RentalListing }) =>
    void (kind === "claim" ? waitUntilClaimed(of, nft, { client, ...timing?.poll }) : waitUntilRentalCloses(of.id, { client, ...timing?.poll })).then(readAgain, readAgain);
  // The dialog watches its own while it is open.
  useTxWatch(
    waiting && !dialog ? waiting.txHash : null,
    () => lookAtReceipt(nft.chainId, waiting!.txHash),
    (end) => {
      if (!waiting) return;
      if (end === "confirmed") return settled(waiting);
      dropSentRental(waiting.rental.id, waiting.txHash);
      setNotice(REVERTED.text);
      void reportShopFailure({ flow: waiting.kind === "claim" ? "claim_land" : "remove_land_rental", error: new TxRevertedError(waiting.txHash), chainId: nft.chainId, account: accountKind });
    },
    timing?.watchMs,
  );
  // One the wallet sent again with another fee has no receipt under its first hash, and the node can take long to read one
  // that confirmed: the LAND itself says it.
  const waitingId = waiting && !dialog ? waiting.rental.id : null;
  const rereadMs = timing?.rereadMs ?? REREAD_MS;
  useEffect(() => {
    if (waitingId === null) return;
    const timer = setInterval(() => {
      if (!document.hidden) refreshRentalListing(waitingId, { client }).then(readAgain, () => {});
    }, rereadMs);
    return () => clearInterval(timer);
  }, [waitingId, rereadMs, client]);

  const asset = { chainId: nft.chainId, contractAddress: nft.contractAddress, tokenId: nft.tokenId, owner: nft.owner };
  // A LAND back in its account after its rental ended was claimed: the rental can show as claimed a moment later.
  const claimedBack = !!result.rental && isRentalExecuted(result.rental) && hasRentalEnded(result.rental, now) && sameAddress(nft.owner, account);
  const rental = claimedBack ? null : result.rental;
  const isOwner = isOwnedBy(asset, account, rental);
  useEffect(() => {
    if (!isOwner) return;
    for (const part of byEmailAccount ? [EthereumRentalAction] : [LandWalletDialog, RentalListingModal, RentalTxModal]) void part.preload();
  }, [isOwner, byEmailAccount]);

  const land = landData(result);
  const word = land.kind === "estate" ? "Estate" : "parcel";
  const chainId = nft.chainId;
  const openRentalId = nft.openRentalId;
  const params = { contractAddress: nft.contractAddress, tokenId: nft.tokenId };
  const noLand = land.kind === "estate" && land.size === 0;
  const dialogAsset = { chainId, ...params, openRentalId, name: nft.name, image: nft.image, category: land.kind === "estate" ? ("estate" as const) : ("parcel" as const) };

  const openDialog = (next: Dialog, opener: HTMLButtonElement) => {
    dialogOpener.current = opener;
    setNotice(null);
    if (walletReady) setDialog(next);
    else setBlocked(next);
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
    if (reads) reload();
  };
  // A dialog that stopped may have found the LAND isn't as this page shows it.
  const closed = () => {
    setByEmail(null);
    setRenting(false);
    reload();
  };
  const dismissed = () => {
    setDialog(null);
    reload();
    // One the wallet sent again with another fee has no receipt under its first hash: the listing says it.
    if (waiting) settled(waiting);
  };

  // Named as the dialog that comes after it.
  const walletTitle = (next: Dialog) =>
    next.kind === "list" ? (next.again ? "List for rent again" : next.rental ? "Edit listing" : "List for rent") : next.kind === "claim" ? `Claim ${land.kind === "estate" ? "Estate" : "Parcel"}` : "Remove listing";

  const dialogs = (
    <DialogBoundary
      onClose={() => {
        setDialog(null);
        setBlocked(null);
        closed();
      }}
    >
      <Suspense fallback={null}>
        {blocked && isOwner ? <LandWalletDialog title={walletTitle(blocked)} what={WALLET_FOR[blocked.kind]} asset={dialogAsset} onClose={() => setBlocked(null)} /> : null}
        {renting ? <RentOnEthereum asset={dialogAsset} empty={noLand} held={isHeldByRentals(asset)} reported={reported} client={client} onClose={(listed) => (listed ? finished(`${nft.name} is listed for rent.`) : closed())} /> : null}
        {byEmail ? (
          <EthereumRentalAction
            kind={byEmail.kind}
            asset={dialogAsset}
            rental={byEmail.rental}
            onEnded={() => settled(byEmail)}
            onClose={(ended) => {
              if (!ended) return closed();
              // A claim is read once the node shows all of it (`settled`): before, the LAND would seem to be nobody's.
              if (byEmail.kind === "claim") finished(`${nft.name} is back in your account.`, { reads: false });
              else finished("The rental listing was removed.");
            }}
          />
        ) : null}
        {dialog && wallet.provider && wallet.signer ? (
          dialog.kind === "list" ? (
            <RentalListingModal
              asset={{ ...dialogAsset, openRentalId: dialog.openRentalId }}
              rental={dialog.rental}
              listForRentAgain={dialog.again}
              reported={reported}
              account={wallet.signer}
              provider={wallet.provider}
              client={client}
              returnFocusRef={dialogOpener}
              timing={timing}
              onClose={dismissed}
              onRemove={() => dialog.rental && setDialog({ kind: "remove", rental: dialog.rental, openRentalId: dialog.openRentalId })}
              {...(dialog.rental ? sendingFrom(dialog, "remove", dialog.rental) : {})}
              onDone={() => finished(`${nft.name} is listed for rent.`)}
            />
          ) : (
            <RentalTxModal
              kind={dialog.kind}
              asset={{ ...dialogAsset, openRentalId: dialog.openRentalId }}
              rental={dialog.rental}
              {...sendingFrom(dialog, dialog.kind, dialog.rental)}
              account={wallet.signer}
              provider={wallet.provider}
              client={client}
              returnFocusRef={dialogOpener}
              timing={timing}
              onClose={dismissed}
              onDone={() => finished(dialog.kind === "claim" ? `${nft.name} is back in your wallet.` : "The rental listing was removed.")}
            />
          )
        ) : null}
      </Suspense>
    </DialogBoundary>
  );

  const said = notice ? <Alert tone="info">{notice}</Alert> : null;
  if (!isOwner) {
    return {
      isOwner,
      dialogs,
      actions: null,
      notices:
        !account && hash === MANAGE_HASH ? (
          <Alert
            tone="info"
            data-testid="land-owner-sign-in"
            control={
              wallet.host?.onSignIn ? (
                <Button size="sm" variant="secondary" onClick={() => wallet.host?.onSignIn?.()}>
                  Sign in
                </Button>
              ) : undefined
            }
          >
            Sign in to manage {nft.name}.
          </Alert>
        ) : account && !rental && isHeldByRentals(asset) && !rentedHere ? (
          // No rental says whose it is: one claimed back shows as claimed a moment before the LAND shows back in its account.
          <>
            {said}
            <Alert
              tone="info"
              actions={
                <Button size="sm" variant="secondary" onClick={reload}>
                  Check again
                </Button>
              }
            >
              {nft.name} is still in the Rentals contract. If you just claimed it back, it can take a few minutes to show here.
            </Alert>
          </>
        ) : (
          said
        ),
    };
  }

  const order = result.order?.status === "open" ? result.order : null;
  const open = isRentalOpen(rental);
  // Its open listing is an earlier owner's, which this account can't take down and nobody can rent it from.
  const earlier = open && !sameAddress(rental?.lessor, account);
  const locked = !!rental && !!account && isLandLocked(account, rental, asset, now);
  const claimable = !!rental && !!account && canBeClaimed(account, rental, asset, now);
  const listAgain = !!rental && claimable && !open;
  const lockedWhy = `Locked until the rent has finished and the ${word} has been claimed back.`;
  // An email account that sells nothing from here, a LAND reported as stolen, which the node refuses to sell or rent out, or
  // an Estate with no parcels, which its registry moves for nobody: taking a listing down and claiming it back stay.
  const listsNothing = reported || noLand || (byEmailAccount && !tradesHere);
  // A wallet that hasn't said its account or its network yet can't be told what it needs.
  const walletUntold = !!wallet.provider && (wallet.walletUnread || wallet.chainId === null);
  const rentDisabled = !!waiting || (!sendsHere && (byEmailAccount || walletUntold));

  const list = (event: MouseEvent<HTMLButtonElement>) => {
    if (!sendsHere) return openDialog({ kind: "list", again: listAgain, rental: open || listAgain ? rental : null, openRentalId }, event.currentTarget);
    setNotice(null);
    setRenting(true);
  };
  const act = (kind: RentalTxKind) => (event: MouseEvent<HTMLButtonElement>) => {
    if (rental) (sendsHere ? openByEmail({ kind, rental }) : openDialog({ kind, rental, openRentalId }, event.currentTarget));
  };

  const rentLabel = earlier
    ? null
    : open && rental
      ? sendsHere || reported || noLand
        ? "Remove rent listing"
        : listsNothing
          ? null
          : "Edit rent listing"
      : listsNothing || (rental && !claimable && !isRentalCancelled(rental))
        ? null
        : claimable
          ? "List for rent again"
          : "Rent";

  const saleAction =
    order && !locked && (sendsHere || reported || noLand) ? (
      <LandLinkButton to={shopPath("tokenCancel", params)} testId="land-remove" variant="secondaryLight">
        Remove sale listing
      </LandLinkButton>
    ) : listsNothing ? null : locked ? (
      <Button className="shop-landtoken__wide" variant="secondaryLight" contentLayout="center" disabled title={lockedWhy}>
        {order ? "Edit sale listing" : "Sell"}
      </Button>
    ) : (
      <LandLinkButton to={shopPath("tokenSell", params)} testId="land-sell" variant="secondaryLight">
        {order ? "Edit sale listing" : "Sell"}
      </LandLinkButton>
    );

  // An email account's transfer dialog refuses a LAND on sale.
  const transfers = !noLand && (!byEmailAccount || (sendsHere && !order));

  return {
    isOwner,
    dialogs,
    // One at a time: what this page can't tell or just did comes before what the LAND's state already says.
    notices: outdated ? (
      <Alert
        tone="warning"
        role="alert"
        actions={
          <Button size="sm" variant="secondary" onClick={reload}>
            Try again
          </Button>
        }
      >
        We couldn&apos;t update this page, so it may show old details.
      </Alert>
    ) : said ? (
      said
    ) : waiting && !dialog ? (
      <Alert
        tone="info"
        actions={
          <Button size="sm" variant="secondary" href={txHref(chainId, waiting.txHash)} target="_blank" rel="noreferrer">
            View transaction
          </Button>
        }
      >
        Your {waiting.kind === "claim" ? "claim" : "listing's removal"} was sent, and this page doesn&apos;t show it yet. If it was cancelled, reload the page to try again.
      </Alert>
    ) : noLand ? (
      <Alert tone="warning">This Estate has been dissolved.</Alert>
    ) : (
      <LandState result={result} rental={rental} order={order} earlier={earlier} rents={!listsNothing} transferAfter={byEmailAccount && sendsHere && !locked} claimable={claimable} word={word} parcels={land.kind === "estate" ? land.size : 0} />
    ),
    actions: (
      <>
        {tradesHere || sendsHere ? null : byEmailAccount ? (
          <Alert tone="info" role="note">
            Managing this {word} isn&apos;t available from this account right now.
          </Alert>
        ) : signsInAgain ? (
          <Alert
            tone="warning"
            role="note"
            control={
              wallet.host?.onSignIn ? (
                <Button size="sm" onClick={() => wallet.host?.onSignIn?.()}>
                  Sign in
                </Button>
              ) : undefined
            }
          >
            Sign in again to continue.
          </Alert>
        ) : !canTransact ? (
          <Alert
            tone="warning"
            role="note"
            actions={
              wallet.host?.onConnectWallet ? (
                <Button size="sm" onClick={() => wallet.host?.onConnectWallet?.()}>
                  Connect the wallet
                </Button>
              ) : undefined
            }
          >
            Managing this {word} needs your wallet {account ? shortAddress(account) : ""} in this browser, with some {gasTokenSymbol(chainId)} for the network fees.
          </Alert>
        ) : wrongNetwork ? (
          <Alert
            tone="warning"
            actions={
              <Button size="sm" variant="secondary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(chainId)}>
                {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(chainId)}`}
              </Button>
            }
          >
            Your wallet is on {wallet.chainId ? chainLabel(wallet.chainId) : "another network"}. Managing this {word} runs on {chainLabel(chainId)}.
          </Alert>
        ) : null}
        {signsInAgain ? null : (
          <div className="shop-landtoken__sale-buttons" data-testid="land-owner-actions">
            {claimable ? (
              <Button className="shop-landtoken__wide" contentLayout="center" onClick={act("claim")} disabled={rentDisabled} data-testid="land-claim">
                Claim {word === "parcel" ? "Parcel" : word}
              </Button>
            ) : null}
            {locked ? (
              noLand || (byEmailAccount && !sendsHere) ? null : (
                <Button className="shop-landtoken__wide" variant="dark" contentLayout="center" startIcon={<GeneralTransfer size={24} />} disabled title={lockedWhy}>
                  Transfer
                </Button>
              )
            ) : transfers ? (
              <LandLinkButton to={shopPath("tokenTransfer", params)} testId="land-transfer" variant="dark" icon={<GeneralTransfer size={24} />}>
                Transfer
              </LandLinkButton>
            ) : null}
            {saleAction}
            {rentLabel ? (
              <Button
                className="shop-landtoken__wide"
                variant="text"
                contentLayout="center"
                disabled={rentLabel === "Remove rent listing" ? !sendsHere && rentDisabled : rentDisabled}
                onClick={rentLabel === "Remove rent listing" ? act("remove") : list}
                data-testid="land-rent-out"
              >
                {rentLabel}
              </Button>
            ) : null}
          </div>
        )}
        {locked ? null : (
          <a className="shop-landpdp__link shop-landpdp__creator-hub" href={CREATOR_HUB_HREF}>
            {MANAGE_IN_CREATOR_HUB}
          </a>
        )}
      </>
    ),
  };
}

/** What is going on with the LAND: on sale, listed for rent, rented, or waiting to be claimed back. */
function LandState({
  result,
  rental,
  order,
  earlier,
  rents,
  transferAfter,
  claimable,
  word,
  parcels,
}: {
  result: NftResult;
  rental: RentalListing | null;
  order: NftResult["order"];
  earlier: boolean;
  /** This account can list the LAND for rent, but for what its state stops. */
  rents: boolean;
  /** This account can transfer the LAND, but only while it isn't on sale. */
  transferAfter: boolean;
  claimable: boolean;
  word: string;
  parcels: number;
}) {
  const open = isRentalOpen(rental);
  const end = rental && isRentalExecuted(rental) ? rentalEndDate(rental) : null;
  const perDay = rental ? `${manaText(maxPriceOfPeriods(rental))} MANA a day` : "";
  if (earlier) {
    return (
      <Alert tone="info">
        An earlier owner listed it for rent. Nobody can rent it from that listing while it&apos;s yours, and it will stop showing here by itself.{rents ? " You can list it for rent after that." : ""}
      </Alert>
    );
  }
  if (rental && claimable && !open) {
    return (
      <Alert tone="info" title={end ? "The rental is over" : undefined}>
        {end && rental.tenant ? (
          <>
            You can claim your {word} back from <AccountName address={rental.tenant} />.
          </>
        ) : (
          `Your ${word} is still in the Rentals contract. Claim it back to sell or transfer it.`
        )}
      </Alert>
    );
  }
  if (rental && end) {
    return (
      <Alert tone="info" title={`Rented until ${mediumDateText(end.getTime())}`}>
        {rental.tenant ? <AccountName address={rental.tenant} /> : "Someone"} rents it for {perDay}
        {rental.startedAt ? `, since ${mediumDateText(rental.startedAt)}` : ""}. You can&apos;t transfer it, sell it or build on it until the rent has finished and you&apos;ve claimed it back.
      </Alert>
    );
  }
  // The seller of an Estate listed before its registry changed has to list it again: said on its own by the page.
  const sold = order && !isEstateListingAffectedByUpgrade(parcels, order.createdAt) ? order : null;
  if (!sold && !(rental && open)) return null;
  const buy = sold ? `buy it for ${manaText(sold.price)} MANA until ${mediumDateText(epochMs(sold.expiresAt))}` : null;
  const target = rental?.target && !NO_ONE.test(rental.target) ? rental.target : null;
  const rent = rental && open ? `rent it for ${perDay} until ${mediumDateText(rental.expiration)}` : null;
  const periods = rental && open ? ` It can be rented for ${periodDays(sortPeriods(rental.periods))}.` : "";
  const together = !!buy && !!rent && !target;
  return (
    <Alert tone="info" title={buy && rent ? "Listed for sale and for rent" : buy ? "Listed for sale" : "Listed for rent"} data-land={result.nft.tokenId}>
      {buy ? `Anyone can ${buy}${together ? "," : "."} ` : null}
      {rent ? (
        <>
          {together ? "or" : <>{target ? <AccountName address={target} /> : "Anyone"} can</>} {rent}.
        </>
      ) : null}
      {periods}
      {sold && transferAfter ? " To transfer it, remove the sale listing first." : ""}
      {claimable ? ` The ${word} is still unclaimed. Claim it back to sell or transfer it.` : ""}
    </Alert>
  );
}
