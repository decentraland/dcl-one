// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx, BidModal/BidModal.{tsx,css}),
//       webapp/src/modules/bid/sagas.ts (PLACE_BID); catalyrst-v2 ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// An offer on an item or a token, in the design system's Send Offer modal (ShopSendOffer): the price and the expiry the
// buyer sets, then the MANA approval, the signature and the publication, then "Offer sent!". The page that opens it
// owns the item; this owns the offer's reads and its write.

import { AllowanceClearedError, CLEARING_FIRST } from "@shop/market/lib/allowance";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useLinkClickHandler, useLocation } from "react-router";

import { Alert, Button, cardRarity, ShopContractLink, ShopCreditsAmount, ShopManaAmount, ShopSendOffer, type ShopSendOfferSendStep, type ShopSendOfferStep } from "@dcl/one-ui";
import { useProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { EvmAddress } from "@shop/model/address";
import { chainLabel, isPolygon, nativeGasRequired } from "@shop/model/chain";
import { formatMana, formatManaPrice, formatUsd, manaUsdCentsCeil, type ManaUsdRate, type ManaWei } from "@shop/model/money";
import type { CreditCatalogItem } from "@catalyst-api/market/CreditCatalogItem";
import { ReviewEndedError } from "@shop/model/review";
import type { WalletGuidance } from "@shop/model/settlement";
import { shopPath } from "@shop/route-pages";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { fetchBidsByAsset } from "@shop/market/lib/api";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { latestOffChainMarketplace, marketplaceName } from "@shop/market/lib/contracts";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { useManaRate } from "../../credits/hooks";
import ManaGuidance from "../../wallet/ManaGuidance";
import { parseTypedMana, readManaBalance, typedManaProblem } from "../lib/mana";
import { declined, WALLET_ON_ANOTHER_ACCOUNT, WalletAccountChangedError } from "../lib/tx";
import { DEFAULT_BID_DAYS, placeBid, type BidPhase, type BidTarget } from "../purchase/bids";
import { offerTotal, OfferTermsChangedError, OfferUnderWayError, readOfferTerms } from "../purchase/offerAllowance";
import { dateAfterToday, dateInputMs, dateInputValue, manaNetwork } from "../pages/tokenActionUi";
import { LoadFailure, NetworkNotice, shortAddr, useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "./kit";
import { useOfferedEstate } from "./useOfferedEstate";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

const DAY = 86_400_000;
/** The account's wallets, where it buys or moves MANA. */
export const WALLETS_HREF = "/account/wallets";

/** An offer being sent: the phase it is in, none while its balance is checked, and the MANA its approval covers, if it takes one. */
type Sending = { phase: BidPhase | null; approves: { total: string | null } | null };

/** What happens now. `asks`: the account's own wallet asks it to confirm; an email account's in-app one doesn't. */
function sendingLead({ phase, approves }: Sending, asks: boolean, chain: string): string {
  if (phase === "clearing") return CLEARING_FIRST;
  if (phase === "approving") return asks ? `Authorize ${approves?.total ? `${approves.total} MANA` : "your MANA"} in your wallet, then wait for ${chain} to confirm it.` : "Authorizing your MANA…";
  if (phase === "signing") return asks ? "Sign the offer in your wallet. It has no network fee." : "Signing your offer…";
  if (phase === "publishing") return "Publishing your offer…";
  return "Checking your MANA balance…";
}

/** The steps the offer takes, and where it is in them. */
function sendingSteps({ phase, approves }: Sending, contract: { name: string; href?: string }, chain: string): ShopSendOfferSendStep[] {
  const steps = [...(approves ? (["approving"] as const) : []), "signing" as const, "publishing" as const];
  const at = phase === null ? -1 : steps.indexOf(phase === "clearing" ? "approving" : phase);
  const total = approves?.total ? `up to ${approves.total} MANA` : "your MANA";
  return steps.map((id, i) => {
    const state = i < at ? "done" : i === at ? "current" : "waiting";
    if (id === "approving")
      return {
        id,
        state,
        label: state === "done" ? "MANA authorized" : `Authorize ${total}`,
        detail: (
          <>
            For <ShopContractLink {...contract} /> on {chain}
          </>
        ),
      };
    if (id === "signing") return { id, state, label: state === "done" ? "Offer signed" : "Sign the offer" };
    return { id, state, label: "Publish the offer" };
  });
}

/** What an offer is made on: the token or the item, and what the dialog shows of it. */
export type BidSubject = {
  target: BidTarget;
  name: string;
  image: string;
  owner: string | null;
  href: string;
  rarity?: string | null;
  /** The item's creator, for the card's creator line. */
  creator?: string | null;
  /** What the item or token sells for now, when it is on sale: the card's price, beside the offer. */
  price?: OfferPrice | null;
};

/** The start of the next local day: the first day a form takes. */
export function tomorrow(ms: number): number {
  const day = new Date(ms);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
}

/** A price in what it is sold for: an item's in Credits, a token's resale in MANA. */
export type OfferPrice = { kind: "credits"; credits: number } | { kind: "mana"; wei: ManaWei };

/**
 * An item's price in Credits while it is on sale, or none. Never its `price`: that is MANA for some items and dollars for
 * those priced in Credits, and the row doesn't say which.
 */
export function itemPrice(item: Pick<CreditCatalogItem, "isOnSale"> & Partial<Pick<CreditCatalogItem, "priceCredits">>): OfferPrice | null {
  return item.isOnSale && item.priceCredits && item.priceCredits > 0 ? { kind: "credits", credits: item.priceCredits } : null;
}

/**
 * MANA to two decimals, "about" it when it has more. The total rounds up and the balance down, so a total over the balance
 * never reads as the smaller of the two.
 */
export function roughly(wei: ManaWei, to: "up" | "down"): string {
  const exact = formatMana(wei, { group: true });
  const short = to === "up" ? formatManaPrice(wei) : formatMana(wei, { group: true, decimals: 2 });
  return exact === short ? exact : `about ${short}`;
}

/** MANA in dollars at the marketplace's own rate, or none while it isn't known. */
export function manaInUsd(wei: ManaWei | null, rate: ManaUsdRate | undefined): string | undefined {
  const cents = wei !== null && rate ? manaUsdCentsCeil(wei, rate) : null;
  return cents === null ? undefined : `≈ ${formatUsd(cents)}`;
}

export function BidGuidance({ subject, amount }: { subject: BidSubject; amount: ManaWei | null }) {
  const wallet = useShopWallet();
  const location = useLocation();
  const chainId = subject.target.chainId;
  const guidance: WalletGuidance = {
    chainId,
    nativeGasRequired: nativeGasRequired(chainId),
    account: wallet.session.kind === "web2" ? (wallet.session.account as EvmAddress) : null,
  };
  return (
    <ManaGuidance
      guidance={guidance}
      required={amount}
      requiredNote={`The MANA you offer, held on ${chainLabel(chainId)}.`}
      reasons={["secondarySale"]}
      item={{ name: subject.name, href: subject.href }}
      returnTo={location.pathname + location.search}
      onSignIn={wallet.host?.onSignIn}
      onConnectWallet={wallet.host?.onConnectWallet}
      onSwitchAccount={wallet.host?.onSwitchAccount}
    />
  );
}

/**
 * The offer dialog on `subject`. An owner is told they can't offer; a buyer who can't sign here is told what they need
 * (sign in, a wallet, MANA); otherwise the price and the expiry, then the offer's write. Closing it while the write runs
 * is not offered: the dialog waits.
 */
export function OfferDialog({ subject, isOwner, onClose, now = Date.now }: { subject: BidSubject; isOwner: boolean; onClose: () => void; now?: () => number }) {
  const qc = useQueryClient();
  const { session, account } = useShopWallet();
  const chainId = subject.target.chainId;
  // On Polygon a web2 account bids with its in-app signer too (the route lets it in while it holds MANA): the MANA
  // approval is relayed and the bid is a signed trade. Elsewhere a bid's MANA approval is a transaction that needs a
  // web3 wallet's gas.
  const relayed = isPolygon(chainId);
  const provider = useShopProvider({ managed: relayed });
  const inApp = useSignsInApp();
  const signs = !!provider && (session.kind === "web3" || (relayed && session.kind === "web2"));
  const block = useWalletBlock("Placing a bid", { managed: relayed });
  const existing = useQuery({
    // Token 0 and item 0 of a collection are two assets, and each account has its own offers on them.
    queryKey: ["bids-by-asset", subject.target.contractAddress, "tokenId" in subject.target ? "token" : "item", "tokenId" in subject.target ? subject.target.tokenId : subject.target.itemId, account],
    queryFn: () => fetchBidsByAsset(shopClient(), subject.target, { bidder: account!, first: 1 }),
    enabled: signs && !isOwner && !!account,
  });
  const mine = existing.data?.total ?? 0;
  const already = `You already have ${mine === 1 ? "a bid" : `${mine} bids`} on this item.`;
  const balanceRead = {
    queryKey: ["mana-balance", chainId, account],
    queryFn: () => readManaBalance(chainId, account!),
  };
  const balance = useQuery({ ...balanceRead, enabled: signs && !!account, staleTime: 30_000 });
  // On Polygon an offer's approval covers the account's other open offers too, so they are read before it can go out.
  const termsRead = {
    queryKey: ["offer-terms", chainId, account],
    queryFn: () => readOfferTerms(account!, chainId),
  };
  const terms = useQuery({ ...termsRead, enabled: relayed && signs && !isOwner && !!account, staleTime: 30_000 });
  const estate = useOfferedEstate(subject.target, signs && !isOwner);
  const creator = useProfile(subject.creator ?? null);
  const rate = useManaRate().data;
  const [price, setPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_BID_DAYS * DAY));
  // An account that can't make this offer any more (it owns the item now, or its wallet changed) stops the one under way.
  const write = useWrite(isOwner || !signs || !!block, { flow: "make_offer", chainId });
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = !dateAfterToday(expiresAt, now());
  const short = amount !== null && balance.isSuccess && balance.data < amount;
  // Only a balance read for this account and chain that covers the offer lets it go out: an unread one doesn't.
  const covered = amount !== null && balance.isSuccess && balance.data >= amount;
  // Like the balance, terms whose last read failed don't let it out.
  const offers = terms.isSuccess ? terms.data : null;
  const total = covered && offers ? offerTotal(offers, amount) : null;
  // What sending it also approves: nothing while the allowance already covers every open offer.
  const approves = offers && total !== null && offers.allowance < total ? total : null;
  const beyond = total !== null && balance.isSuccess && total > balance.data ? total : null;
  const ready = covered && (!relayed || total !== null) && estate.ready;
  const [sendingNow, setSendingNow] = useState<Sending>({ phase: null, approves: null });
  const contract = { name: marketplaceName({ contract: latestOffChainMarketplace(chainId).address, chainId }), href: explorerAddressUrl(chainId, offers?.spender ?? latestOffChainMarketplace(chainId).address) ?? undefined };
  // Held from the click, before the write's own state is drawn, so a second click can't start a second offer.
  const sending = useRef(false);
  const myOffersHref = `${shopPath("myItems")}?section=bids`;
  const openMyOffers = useLinkClickHandler<HTMLAnchorElement>(myOffersHref);

  const submit = () => {
    if (!amount || !ready || invalidDate || write.busy || sending.current || !provider) return;
    const target = subject.target;
    // The offers, the allowance and the total on screen as the buyer sends it: the approval is for these or nothing.
    const shown = offers;
    sending.current = true;
    // On Ethereum the allowance is read as the offer goes out, so its step is always there, with no amount.
    setSendingNow({ phase: null, approves: approves !== null ? { total: formatMana(approves, { group: true }) } : relayed ? null : { total: null } });
    const sent = write.run("Sending your offer…", "Offer sent.", async (_progress, review) => {
      // The balance on screen may be half a minute old, and the dialog may have been open past the expiry.
      const held = await qc.fetchQuery({ ...balanceRead, staleTime: 0 }).catch(() => {
        throw new Error("We couldn't check your MANA balance. Nothing was sent.");
      });
      if (held < amount) throw new Error("You don't have enough MANA for this offer. Nothing was sent.");
      // The warning that the open offers add up to more than the balance comes before the offer, never after it.
      if (total !== null && beyond === null && held < total) throw new Error("Your MANA balance changed, so nothing was sent. Check the amounts and send the offer again.");
      if (!(expiresAtMs > now())) throw new Error("The expiration date has already passed. Nothing was sent.");
      const fingerprint = await estate.fingerprint();
      if (!review.live()) throw new ReviewEndedError("This offer changed before it was signed. Nothing was sent.");
      // The wallet signs this bid and no other: the item, the MANA and the expiry confirmed here.
      const confirmed = confirmIntent({
        kind: "bid",
        account: account ?? "",
        chainId: target.chainId,
        asset: "tokenId" in target ? { kind: "token", contract: target.contractAddress, tokenId: BigInt(target.tokenId), ...(fingerprint ? { extra: fingerprint } : {}) } : { kind: "item", contract: target.contractAddress, itemId: BigInt(target.itemId) },
        priceWei: amount,
        expiresAtMs,
      });
      const bound = intentProvider(provider, confirmed, () => review.live());
      const phases: BidPhase[] = [];
      const onPhase = (phase: BidPhase) => {
        phases.push(phase);
        setSendingNow((now) => ({ ...now, phase }));
      };
      const trade = await placeBid({ provider: bound, review, account: account ?? undefined, target, priceWei: amount, expiresAtMs, terms: shown, fingerprint, onPhase }).catch(async (e: unknown) => {
        // The amounts on screen are read again before the buyer is told they changed.
        if (e instanceof OfferTermsChangedError) await qc.fetchQuery({ ...termsRead, staleTime: 0 }).catch(() => {});
        // One refused for another under way sent nothing, and the other isn't published yet: there is nothing new to read.
        else if (relayed && !(e instanceof OfferUnderWayError)) void qc.invalidateQueries({ queryKey: termsRead.queryKey });
        if (declined(e) && approves !== null && phases.includes("approving") && phases.at(-1) === "signing") {
          throw new Error(`You declined the offer in your wallet, so it wasn't sent. The approval for ${formatMana(approves, { group: true })} MANA stays.`, { cause: e });
        }
        // The bid isn't signed for another account. An approval may have gone out before, so it isn't said that nothing was sent.
        if (e instanceof WalletAccountChangedError) throw new Error(inApp ? "Your sign-in changed before the offer was sent, so it wasn't. Try again." : WALLET_ON_ANOTHER_ACCOUNT, { cause: e });
        // Moved right after an earlier approval was cleared: both are said, since no offer is covered until MANA is approved again.
        if (e instanceof AllowanceClearedError && e.cause instanceof WalletAccountChangedError) throw new Error(`${e.message} ${WALLET_ON_ANOTHER_ACCOUNT}`, { cause: e });
        throw e;
      });
      // The offer is out: the lists read again on their own, and a slow one doesn't hold the dialog.
      void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      void qc.invalidateQueries({ queryKey: ["bids-by-address"] });
      void qc.invalidateQueries({ queryKey: ["offer-terms"] });
      // The page under the dialog lists the offers from its own cache.
      invalidateShopQueries('["activity-offers"');
      invalidateShopQueries('["land-bids"');
      return trade.id;
    });
    void sent.finally(() => {
      sending.current = false;
    });
  };

  const step: ShopSendOfferStep =
    write.state.kind === "done"
      ? { kind: "sent", myOffers: { href: myOffersHref, onClick: openMyOffers }, onContinue: onClose }
      : isOwner
        ? {
            kind: "message",
            message: (
              <p role="alert" data-testid="shop-own-item">
                You own {subject.name}, so you can&apos;t make an offer on it. Offers others make show up in My items.
              </p>
            ),
          }
        : !signs
          ? { kind: "message", message: <BidGuidance subject={subject} amount={null} /> }
          : block
            ? { kind: "message", message: block }
            : estate.empty
            ? {
                kind: "message",
                message: (
                  <>
                    <p role="alert">{estate.empty}</p>
                    {mine > 0 ? <p>{already} You can still cancel from My items.</p> : null}
                  </>
                ),
              }
            : {
                kind: "form",
                network: manaNetwork(chainId),
                price,
                priceInUsd: manaInUsd(amount, rate),
                onPrice: setPrice,
                priceError: short ? "You don't have enough MANA." : amount === null ? typedManaProblem(price) : undefined,
                expiresAt,
                minExpiresAt: dateInputValue(tomorrow(now())),
                onExpiresAt: setExpiresAt,
                expiresAtError: expiresAt === "" ? "Choose an expiration date." : invalidDate ? "Choose a date after today." : undefined,
                status: (
                  <>
                    <WriteStatus state={write.state} />
                    {balance.isError ? (
                      <Alert
                        tone="error"
                        control={
                          <Button size="sm" variant="secondary" onClick={() => void balance.refetch()}>
                            Try again
                          </Button>
                        }
                      >
                        We couldn&apos;t read your MANA balance, so the offer can&apos;t go out yet.
                      </Alert>
                    ) : terms.isError ? (
                      <Alert
                        tone="error"
                        control={
                          <Button size="sm" variant="secondary" onClick={() => void terms.refetch()}>
                            Try again
                          </Button>
                        }
                      >
                        We couldn&apos;t check your other open offers, so this one can&apos;t go out yet.
                      </Alert>
                    ) : estate.retry ? (
                      <Alert
                        tone="error"
                        control={
                          <Button size="sm" variant="secondary" onClick={estate.retry}>
                            Try again
                          </Button>
                        }
                      >
                        We couldn&apos;t read this Estate&apos;s parcels, so the offer can&apos;t go out yet.
                      </Alert>
                    ) : balance.isPending ? (
                      <p role="status">Checking your MANA balance…</p>
                    ) : relayed && terms.isPending ? (
                      <p role="status">Checking your other open offers…</p>
                    ) : null}
                  </>
                ),
                amount: amount === null ? undefined : formatMana(amount, { group: true }),
                approval:
                  offers && approves !== null && amount !== null
                    ? {
                        total: formatMana(approves, { group: true }),
                        parts: offers.open > 0n ? { offer: formatMana(amount, { group: true }), others: formatMana(offers.open, { group: true }) } : undefined,
                        contract,
                        chain: chainLabel(chainId),
                      }
                    : undefined,
                beyondBalance: beyond !== null && balance.isSuccess ? { total: roughly(beyond, "up"), balance: roughly(balance.data, "down"), getManaHref: WALLETS_HREF } : undefined,
                canSend: ready && !invalidDate,
                sending: write.busy ? { lead: sendingLead(sendingNow, session.kind === "web3", chainLabel(chainId)), steps: sendingSteps(sendingNow, contract, chainLabel(chainId)) } : undefined,
                onSend: submit,
              };

  const notice =
    step.kind === "form" ? (
      <>
        {!relayed ? <NetworkNotice chainId={chainId} /> : null}
        {existing.isError ? <LoadFailure error={existing.error} what="Your existing bids" onRetry={() => void existing.refetch()} /> : null}
        {mine > 0 ? (
          <p role="status">
            {already} A new bid does not replace it; cancel the old one from My items if you like.
          </p>
        ) : null}
      </>
    ) : null;

  const creatorName = subject.creator ? creator?.name?.trim() || shortAddr(subject.creator) : null;
  return (
    <ShopSendOffer
      item={{
        name: subject.name,
        image: subject.image,
        rarity: cardRarity(subject.rarity),
        creator: creatorName ? { name: creatorName, picture: creator?.picture ?? undefined } : undefined,
        detail: estate.detail,
        ...(subject.price?.kind === "credits"
          ? { price: <ShopCreditsAmount credits={subject.price.credits} size={20} /> }
          : subject.price
            ? { price: <ShopManaAmount wei={subject.price.wei} chainId={chainId} size={20} />, priceInUsd: manaInUsd(subject.price.wei, rate) }
            : {}),
      }}
      step={step}
      balance={signs && balance.isSuccess ? <ShopManaAmount wei={balance.data} chainId={chainId} /> : undefined}
      notice={notice}
      onClose={onClose}
    />
  );
}
