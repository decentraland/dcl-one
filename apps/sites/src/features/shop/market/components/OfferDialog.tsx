// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx, BidModal/BidModal.{tsx,css}),
//       webapp/src/modules/bid/sagas.ts (PLACE_BID); catalyrst-v2 ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// An offer on an item or a token, in the design system's Send Offer modal (ShopSendOffer): the price and the expiry the
// buyer sets, then the MANA approval, the signature and the publication, then "Offer sent!". A wallet whose MANA isn't
// authorized for it yet authorizes and signs in two steps, each its own press; an email account, which is asked nothing
// more, sends it all in one. The page that opens it owns the item; this owns the offer's reads and its write.

import type { Exit } from "@shop/checkout/chain/attempts";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { AllowanceClearedError, AuthorizationUnreadError, CLEARING_FIRST } from "@shop/market/lib/allowance";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLinkClickHandler } from "react-router";

import { Alert, Button, cardRarity, ShopContractLink, ShopCreditsAmount, ShopManaAmount, ShopManaText, ShopSendOffer, type ShopSendOfferApproval, type ShopSendOfferSendStep, type ShopSendOfferStep } from "@dcl/one-ui";
import { useProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { formatMana, formatManaPrice, formatUsd, manaUsdCentsCeil, type ManaUsdRate, type ManaWei } from "@shop/model/money";
import type { CreditCatalogItem } from "@catalyst-api/market/CreditCatalogItem";
import { ReviewEndedError } from "@shop/model/review";
import { shopPath } from "@shop/route-pages";
import { isShopApiError } from "@shop/api/client";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { fetchBidsByAsset, type Bid } from "@shop/market/lib/api";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { latestOffChainMarketplace, marketplaceName } from "@shop/market/lib/contracts";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { DialogShell } from "../../checkout/components/CheckoutDialog";
import { useManaRate } from "../../credits/hooks";
import { approvalPending, parseTypedMana, readManaAllowance, readManaBalance, typedManaProblem } from "../lib/mana";
import { bounded, declined, isTxPending, READ_TIMEOUT_MS, WALLET_ON_ANOTHER_ACCOUNT, WalletAccountChangedError } from "../lib/tx";
import { approveBid, DEFAULT_BID_DAYS, isBidExpired, isBidTrade, placeBid, type BidPhase, type BidTarget } from "../purchase/bids";
import { offerTotal, OffersUnreadError, OfferTermsChangedError, OfferUnderWayError, readOfferTerms, type OfferTerms } from "../purchase/offerAllowance";
import { dateAfterToday, dateInputMs, dateInputValue, dateProblem, dateRefused, lastDateInput } from "../pages/tokenActionUi";
import { CancelOfferDialog } from "./CancelOfferDialog";
import { LoadFailure, manaNetworkOf, NetworkNotice, shortAddr, useRelaysOnly, useShopProvider, useSignsInApp, useWalletBlock, useWrite, writeFailureText, WriteStatus } from "./kit";
import { OpenOffer } from "./OpenOffer";
import { PayFeeBody, payOffer } from "./payFee";
import { retryOf, TryAgainBody } from "./tryAgain";
import { DialogHint, TokenAsset } from "./tokenDialog";
import { EstateCheckError, useOfferedEstate } from "./useOfferedEstate";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { reportBidPlaced } from "../lib/funnelEvents";

const DAY = 86_400_000;
/** The account's wallets, where it buys or moves MANA. */
export const WALLETS_HREF = "/account/wallets";

/**
 * The signed offer among `bids`, the account's own, that keeps it from making another on `target`: the Shop takes one at a
 * time. An item's bids come with those on its copies, which are other offers, and an on-chain bid keeps nothing out.
 */
function openOfferOn(target: BidTarget, bids: Bid[] | undefined, now: number): Bid | null {
  return bids?.find((bid) => isBidTrade(bid) && bid.chainId === target.chainId && !isBidExpired(bid, now) && ("tokenId" in target ? bid.tokenId === target.tokenId : !bid.tokenId)) ?? null;
}

const HAS_OFFER = "You already have an offer on this, so this one wasn't sent. To make another one, cancel it in My items first or let it expire.";
/** The Shop refuses a second offer, and an offer it already has: a lost answer to the first press leaves that one out. */
const REFUSED_OFFER = "You already have an offer on this. To make another one, cancel it in My items first or let it expire.";

/** An offer, or its approval, being sent: the phase it is in, none while its balance is checked, and the MANA its approval covers, if it takes one. */
type Sending = { phase: BidPhase | null; approves: string | null };

/** What happens now. `asks`: the account's own wallet asks it to confirm; an email account's in-app one doesn't. */
function sendingLead({ phase, approves }: Sending, asks: boolean, chain: string): string {
  if (phase === "clearing") return CLEARING_FIRST;
  if (phase === "approving") return asks ? `Authorize ${approves} MANA in your wallet, then wait for ${chain} to confirm it.` : "Authorizing your MANA…";
  if (phase === "signing") return asks ? "Sign the offer in your wallet. It has no network fee." : "Signing your offer…";
  if (phase === "publishing") return "Publishing your offer…";
  return "Checking your MANA balance…";
}

/** What the form says of it, which has no Authorize to press again. */
const stillConfirming = (chainId: number): string => `Your MANA authorization is still confirming on ${chainLabel(chainId)}.`;

/** What its own step says of it. `cause`: the approval still out. */
const checkAgain = (chainId: number, cause: unknown): Error => new Error(`${stillConfirming(chainId)} Press Authorize again in a moment to check it.`, { cause });

/** The steps of an offer sent in one press, and where it is in them. */
function sendingSteps({ phase, approves }: Sending, contract: { name: string; href?: string }, chain: string): ShopSendOfferSendStep[] {
  const steps = [...(approves ? (["approving"] as const) : []), "signing" as const, "publishing" as const];
  const at = phase === null ? -1 : steps.indexOf(phase === "clearing" ? "approving" : phase);
  return steps.map((id, i) => {
    const state = i < at ? "done" : i === at ? "current" : "waiting";
    if (id === "approving")
      return {
        id,
        state,
        label: state === "done" ? "MANA authorized" : `Authorize up to ${approves} MANA`,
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

/**
 * A wallet's offer in two steps. `warned`: the form said that the open offers add up to more than the balance.
 * `authorized`: what was authorized for it in the first step, once it was. `pending`: why an authorization that went out for
 * it may still be confirming, whatever a later press ended in; null when none is.
 */
type Completing = { warned: boolean; authorized: { terms: OfferTerms | null } | null; pending: unknown };

/** What an offer is made on: the token or the item, and what the dialog shows of it. */
export type BidSubject = {
  target: BidTarget;
  name: string;
  image: string;
  owner: string | null;
  href: string;
  rarity?: string | null;
  category?: string | null;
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

/**
 * The offer dialog on `subject`. An owner is told they can't offer; a buyer who can't sign here is told what they need
 * (sign in, a wallet, MANA); otherwise the price and the expiry, then the offer's write. Closing it while the write runs
 * is not offered: the dialog waits.
 */
export function OfferDialog({ subject, isOwner, onClose, now = Date.now }: { subject: BidSubject; isOwner: boolean; onClose: () => void; now?: () => number }) {
  const qc = useQueryClient();
  const { session, account, host } = useShopWallet();
  const chainId = subject.target.chainId;
  // On Polygon a web2 account bids with its in-app signer too (the route lets it in while it holds MANA): the MANA
  // approval is relayed and the bid is a signed trade. Elsewhere a bid's MANA approval is a transaction that needs a
  // web3 wallet's gas.
  const relayed = isPolygon(chainId);
  const marketplace = latestOffChainMarketplace(chainId).address;
  const provider = useShopProvider({ managed: relayed });
  const inApp = useSignsInApp();
  const relaysOnly = useRelaysOnly();
  const signs = !!provider && (session.kind === "web3" || (relayed && session.kind === "web2"));
  const block = useWalletBlock("Making an offer", { managed: relayed });
  const existing = useQuery({
    // Token 0 and item 0 of a collection are two assets, and each account has its own offers on them.
    queryKey: ["bids-by-asset", subject.target.contractAddress, "tokenId" in subject.target ? "token" : "item", "tokenId" in subject.target ? subject.target.tokenId : subject.target.itemId, account],
    queryFn: () => bounded(fetchBidsByAsset(shopClient(), subject.target, { bidder: account!, first: 100 }), READ_TIMEOUT_MS),
    enabled: signs && !isOwner && !!account,
    // The offer waits for it, and goes on without it: the Shop refuses a second one itself.
    retry: false,
  });
  const openOffer = openOfferOn(subject.target, existing.data?.results, now());
  const [cancelling, setCancelling] = useState<Bid | null>(null);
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
  // Elsewhere it covers this offer alone, so what is authorized already says whether it takes one.
  const allowanceRead = {
    queryKey: ["offer-allowance", chainId, account],
    queryFn: () => bounded(readManaAllowance(chainId, account!, marketplace), READ_TIMEOUT_MS),
  };
  const allowance = useQuery({ ...allowanceRead, enabled: !relayed && signs && !isOwner && !!account, staleTime: 30_000 });
  const estate = useOfferedEstate(subject.target, signs && !isOwner);
  const creator = useProfile(subject.creator ?? null);
  const rate = useManaRate().data;
  const [price, setPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_BID_DAYS * DAY));
  // An account that can't make this offer any more (it owns the item now, or its wallet changed) stops the one under way.
  const write = useWrite(isOwner || !signs || !!block, { flow: "make_offer", chainId });
  // The approval as a step of its own: its end isn't the offer's.
  const permit = useWrite(isOwner || !signs || !!block, { flow: "make_offer", chainId });
  const [completing, setCompleting] = useState<Completing | null>(null);
  const amount = useMemo(() => parseTypedMana(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const dayPassed = () => !dateAfterToday(expiresAt, now());
  const invalidDate = dateProblem(expiresAt, now());
  const short = amount !== null && balance.isSuccess && balance.data < amount;
  // Only a balance read for this account and chain that covers the offer lets it go out: an unread one doesn't.
  const covered = amount !== null && balance.isSuccess && balance.data >= amount;
  // Like the balance, terms whose last read failed don't let it out.
  const offers = terms.isSuccess ? terms.data : null;
  const total = covered && offers ? offerTotal(offers, amount) : null;
  // What sending it also approves: nothing while the allowance already covers every open offer.
  const allowed = relayed ? (offers?.allowance ?? null) : allowance.isSuccess ? allowance.data : null;
  const needed = relayed ? total : covered ? amount : null;
  const approves = needed !== null && allowed !== null && allowed < needed ? needed : null;
  const beyond = total !== null && balance.isSuccess && total > balance.data ? total : null;
  const ready = needed !== null && allowed !== null && estate.ready;
  /** The authorization under way is the wallet's to send, and pays a fee. */
  const [paying, setPaying] = useState(false);
  const [sendingNow, setSendingNow] = useState<Sending>({ phase: null, approves: null });
  // The approval as it was when it was asked for: the reads behind the one on screen may move while it confirms.
  const [asked, setAsked] = useState<ShopSendOfferApproval | undefined>();
  const contract = { name: marketplaceName({ contract: marketplace, chainId }), href: explorerAddressUrl(chainId, offers?.spender ?? marketplace) ?? undefined };
  const asks = session.kind === "web3";
  const busy = write.busy || permit.busy;
  const unread = [balance, terms, allowance].filter((read) => read.isError);
  // Which of its two steps a wallet's offer is at. One under way keeps its own; otherwise what is authorized says it, and
  // the form comes back when that can't be told any more. An authorization that may still be confirming keeps its step while a
  // read it needs fails: Authorize reads it again.
  const at = !completing ? null : permit.busy ? "authorize" : completing.authorized || write.busy ? "sign" : !ready ? (completing.pending && !short && unread.length > 0 ? "authorize" : null) : approves !== null ? "authorize" : "sign";
  // Once the form is back it stays: the steps start with Send offer, never by themselves.
  if (completing && (at === null || (openOffer && !busy))) setCompleting(null);
  // Authorized by what was read, as one still confirming is once it gets in: from here on the same as authorized by its press.
  if (completing && at === "sign" && !completing.authorized && !write.busy && needed !== null) setCompleting({ ...completing, authorized: { terms: offers }, pending: null });
  // An open offer takes the form's place. Once it ended, what failed because of it has nothing more to say in the form.
  const stood = useRef(false);
  useEffect(() => {
    if (openOffer) stood.current = true;
    else if (stood.current) {
      stood.current = false;
      for (const run of [write, permit]) if (run.state.kind === "failed") run.reset();
    }
  });
  // Held from the click, before the write's own state is drawn, so a second click can't start a second offer.
  const sending = useRef(false);
  /** The open offers the last authorization was for: paying for it once refused is for these, whatever was read since. */
  const refusedFor = useRef<OfferTerms | null>(null);
  const myOffersHref = `${shopPath("myItems")}?section=bids`;
  const openMyOffers = useLinkClickHandler<HTMLAnchorElement>(myOffersHref);

  /** The day chosen came since the dialog was drawn: only the form can take another date, and drawn again it says so. */
  const askAnotherDate = () => {
    // The step's own failure stays behind: the form has no Authorize to press again.
    permit.reset();
    write.reset();
    setCompleting(null);
  };

  /**
   * Sends the approval alone (`authorize`), the offer whose MANA is authorized (`sign`), or both in one press (`all`), each
   * after the same checks. `paying`: the wallet whose owner chose to send the approval and pay the fee, for the offers it was refused with.
   * `exit`: the buyer was warned of an earlier approval, and tries this one again.
   */
  const send = (part: "authorize" | "sign" | "all", paying?: Eip1193Provider, exit?: Exit) => {
    const paid = !!paying;
    const wallet = paying ?? provider;
    const authorized = part === "sign" ? (completing?.authorized ?? null) : null;
    // What was authorized is known, whatever a read since then says.
    if (!amount || !(authorized ? estate.ready : ready) || busy || sending.current || !wallet) return;
    if (dayPassed()) return askAnotherDate();
    const target = subject.target;
    // The offers, the allowance and the total on screen as the buyer sends it: the approval is for these or nothing.
    const shown = authorized ? authorized.terms : paid || exit ? refusedFor.current : offers;
    if (part !== "sign") refusedFor.current = shown;
    const all = shown ? offerTotal(shown, amount) : null;
    const warned = completing ? completing.warned : beyond !== null;
    const mana = approves === null ? null : formatMana(approves, { group: true });
    // Once an authorization went out something was sent, so it is the offer that wasn't.
    const pending = part === "authorize" ? (completing?.pending ?? null) : null;
    const went = authorized !== null || pending !== null;
    const unsent = went ? "The offer wasn't sent." : "Nothing was sent.";
    // What has to be changed or read again in the form.
    const inForm = (error: Error) => {
      setCompleting(null);
      return error;
    };
    sending.current = true;
    setSendingNow({ phase: null, approves: part === "sign" ? null : mana });
    setPaying(paid);
    if (part === "authorize") setAsked(approval);
    else permit.reset();
    const run = part === "authorize" ? permit.run : write.run;
    const sent = run("Sending your offer…", "Offer sent.", async (_progress, review) => {
      // Another tab or device may have made an offer on this since. A failed read keeps nothing back.
      const own = existing.refetch();
      // The balance on screen may be half a minute old, and the dialog may have been open past the expiry.
      const held = await qc.fetchQuery({ ...balanceRead, staleTime: 0 }).catch(() => {
        // This press didn't get to look at the approval sent before, so it is as it was.
        if (pending !== null) throw checkAgain(chainId, pending);
        throw new Error(`We couldn't check your MANA balance. ${unsent}`);
      });
      if (held < amount) throw inForm(new Error(`You don't have enough MANA for this offer. ${unsent}`));
      // The warning that the open offers add up to more than the balance comes before the offer, never after it.
      if (all !== null && !warned && held < all) throw inForm(new Error(`Your open offers now add up to more than your MANA, so ${went ? "the offer wasn't sent" : "nothing was sent"}. Check the amounts and send the offer again.`));
      if (openOfferOn(target, (await own).data?.results, now())) throw inForm(new Error(HAS_OFFER));
      if (!(expiresAtMs > now())) throw inForm(new Error(`The expiration date has already passed. ${unsent}`));
      const fingerprint = await estate.fingerprint().catch((e: unknown) => {
        if (pending !== null && e instanceof EstateCheckError && e.later) throw checkAgain(chainId, pending);
        const said = went && e instanceof EstateCheckError ? new Error(`${e.why} ${unsent}`, { cause: e }) : (e as Error);
        throw e instanceof EstateCheckError && !e.later ? inForm(said) : said;
      });
      // The day chosen may have come during those reads, with its end still ahead: only the form can take another date.
      if (dayPassed()) throw inForm(new Error(unsent));
      if (!review.live()) throw new ReviewEndedError(`This offer changed before it was signed. ${unsent}`);
      // The wallet signs this bid and no other: the item, the MANA and the expiry confirmed here.
      const confirmed = confirmIntent({
        kind: "bid",
        account: account ?? "",
        chainId: target.chainId,
        asset: "tokenId" in target ? { kind: "token", contract: target.contractAddress, tokenId: BigInt(target.tokenId), ...(fingerprint ? { extra: fingerprint } : {}) } : { kind: "item", contract: target.contractAddress, itemId: BigInt(target.itemId) },
        priceWei: amount,
        expiresAtMs,
      });
      const bound = intentProvider(wallet, confirmed, () => review.live());
      const phases: BidPhase[] = [];
      const onPhase = (phase: BidPhase) => {
        phases.push(phase);
        setSendingNow((now) => ({ ...now, phase }));
      };
      const bid = { provider: bound, review, account: account ?? undefined, target, priceWei: amount, terms: shown, onPhase };
      const failed = async (e: unknown): Promise<never> => {
        // The amounts on screen are read again before the buyer is told they changed.
        if (e instanceof OfferTermsChangedError) {
          await (relayed ? qc.fetchQuery({ ...termsRead, staleTime: 0 }) : qc.fetchQuery({ ...allowanceRead, staleTime: 0 })).catch(() => {});
          // The one sent before is still on its way: its step stays, now for the amounts just read.
          if (pending !== null && account && approvalPending(chainId, account, marketplace)) throw new Error(`${checkAgain(chainId, pending).message} ${unsent}`, { cause: pending });
          throw inForm(went ? new Error("Your open offers or your MANA authorization changed, so the offer wasn't sent. Check the amounts and send the offer again.", { cause: e }) : e);
        }
        // One refused for another under way sent nothing, and the other isn't published yet: there is nothing new to read.
        if (!(e instanceof OfferUnderWayError)) void qc.invalidateQueries({ queryKey: relayed ? termsRead.queryKey : allowanceRead.queryKey });
        if (phases.at(-1) === "publishing") {
          // Whatever the answer, an offer on this may be out: read again, it takes the form's place.
          void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
          if (isShopApiError(e) && e.status === 409) throw inForm(new Error(REFUSED_OFFER, { cause: e }));
        }
        // How much stays isn't said: an earlier authorization may have got in with more than this offer needs.
        const stays = authorized !== null || (phases.includes("approving") && phases.at(-1) === "signing");
        if (declined(e) && stays) throw new Error("You didn't sign the offer, so it wasn't sent. The authorization stays.", { cause: e });
        if (part === "authorize") {
          // Whatever stopped this press, the one sent before is over only when its record is.
          const out = isTxPending(e) ? e : account && approvalPending(chainId, account, marketplace) ? pending : null;
          setCompleting((now) => now && { ...now, pending: out });
          if (out !== null && (isTxPending(e) || e instanceof OffersUnreadError)) throw checkAgain(chainId, out);
        }
        if (authorized && e instanceof AuthorizationUnreadError) throw new Error("We couldn't read your MANA authorization, so the offer wasn't sent. Try again in a moment.", { cause: e });
        const late = dateRefused(e);
        if (late) throw inForm(new Error(`${late} The offer wasn't sent.`, { cause: e }));
        // An approval may have gone out before, so it isn't said that nothing was sent.
        if (inApp && e instanceof WalletAccountChangedError) throw new Error("Your sign-in changed before the offer was sent, so it wasn't. Try again.", { cause: e });
        // Moved right after an earlier approval was cleared: both are said, since no offer is covered until MANA is approved again.
        if (e instanceof AllowanceClearedError && e.cause instanceof WalletAccountChangedError) throw new Error(`${e.message} ${WALLET_ON_ANOTHER_ACCOUNT}`, { cause: e });
        throw e;
      };
      if (part === "authorize") {
        await approveBid({ ...bid, paid }).catch(failed);
        return null;
      }
      const trade = await placeBid({ ...bid, expiresAtMs, fingerprint, approved: part === "sign" || approves === null }).catch(failed);
      if (subject.category) void reportBidPlaced({ category: subject.category, tokenId: "tokenId" in target ? target.tokenId : null, itemId: "itemId" in target ? target.itemId : null, priceWei: bid.priceWei });
      // The offer is out: the lists read again on their own, and a slow one doesn't hold the dialog.
      void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      void qc.invalidateQueries({ queryKey: ["bids-by-address"] });
      void qc.invalidateQueries({ queryKey: ["offer-terms"] });
      void qc.invalidateQueries({ queryKey: ["offer-allowance"] });
      // The page under the dialog lists the offers from its own cache.
      invalidateShopQueries('["activity-offers"');
      invalidateShopQueries('["land-bids"');
      return trade.id;
    }, exit);
    void sent
      .then((done) => {
        if (!done || part !== "authorize" || approves === null || mana === null) return;
        permit.reset();
        // The offer goes out on the terms it was authorized for: reading them again could still give what there was before.
        setCompleting({ warned, authorized: { terms: shown }, pending: null });
        void qc.invalidateQueries({ queryKey: relayed ? termsRead.queryKey : allowanceRead.queryKey });
      })
      .finally(() => {
        sending.current = false;
      });
  };

  /** Reads again what couldn't be read of an authorization still confirming; with everything read, Authorize goes on. */
  const reread = () => {
    if (dayPassed()) return askAnotherDate();
    unread.forEach((read) => void read.refetch());
  };

  /** A change in the form is another offer: its steps start with Send offer, never by themselves once a read recovers. */
  const editing = () => setCompleting(null);

  const submit = () => {
    if (!ready || existing.isPending || invalidDate || busy) return;
    if (dayPassed()) return askAnotherDate();
    if (!asks || approves === null) return send("all");
    // Its own wallet asks for each, so each is a step of its own.
    write.reset();
    permit.reset();
    setCompleting({ warned: beyond !== null, authorized: null, pending: null });
  };

  // What sending it also approves, as the form or its own step says it.
  const approval: ShopSendOfferApproval | undefined =
    approves !== null && amount !== null
      ? {
          total: formatMana(approves, { group: true }),
          parts: offers && offers.open > 0n ? { offer: formatMana(amount, { group: true }), others: formatMana(offers.open, { group: true }) } : undefined,
          contract,
          chain: chainLabel(chainId),
        }
      : undefined;

  // Offline they wait for a connection, and so does the step.
  const rereading = at === "authorize" && !busy && !ready && unread.some((read) => read.fetchStatus !== "idle");
  // An authorization's failure ends with its step: Sign offer comes once the MANA is authorized, whatever its wait said.
  const failure = permit.state.kind === "failed" && at !== "sign" ? permit.state : write.state.kind === "failed" ? write.state : null;
  // The relay didn't cover the authorization, and sent nothing: a wallet's owner can pay for it.
  const pays = at === "authorize" && !busy && !rereading && !completing?.pending && permit.state.kind === "failed" && !relaysOnly ? payOffer(permit.state.error) : null;
  /** An earlier approval may still run: the same one goes again only if the buyer chooses to. */
  const exit = busy || rereading || completing?.pending ? null : failure ? retryOf((failure as { error: unknown }).error) : null;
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
        : !signs && !relayed
          ? {
              kind: "message",
              message:
                session.kind === "web2" ? (
                  // Its page offers it nothing here: only a link to the offer leads to this.
                  <Alert tone="info" data-testid="shop-offer-not-here">
                    You can&apos;t make offers on {chainLabel(chainId)} from this account.
                  </Alert>
                ) : (
                  <Alert tone="info" data-testid="shop-offer-needs-wallet">
                    Offers on {chainLabel(chainId)} are made in <ShopManaText network={manaNetworkOf(chainId)} /> from a web3 wallet, which also pays the network fee.
                  </Alert>
                ),
              action: session.kind !== "web2" && host?.onConnectWallet ? { label: "Connect a wallet", onClick: () => host.onConnectWallet?.() } : undefined,
            }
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
            : openOffer && !busy
            ? {
                kind: "message",
                message: (
                  <OpenOffer
                    offer={openOffer}
                    onCancel={() => {
                      permit.reset();
                      write.reset();
                      setCancelling(openOffer);
                    }}
                    onCheck={() => void existing.refetch()}
                  />
                ),
              }
            : at !== null
            ? {
                kind: "complete",
                network: manaNetworkOf(chainId),
                settingsHref: shopPath("settings"),
                busy: busy ? sendingLead(sendingNow, asks, chainLabel(chainId)) : rereading ? "Checking your MANA authorization…" : undefined,
                reading: rereading,
                status: failure && !busy && !rereading ? <Alert tone="error">{writeFailureText(failure.error, relaysOnly)}</Alert> : null,
                onNext: () => (at === "authorize" && !ready ? reread() : send(at)),
                ...(at === "sign"
                  ? { at, amount: formatMana(amount ?? (0n as ManaWei), { group: true }) }
                  : { at, approval: { ...(permit.busy || !approval ? asked : approval)!, contract: { ...contract, name: "Decentraland Marketplace" } }, networkFee: !relayed || paying }),
              }
            : {
                kind: "form",
                network: manaNetworkOf(chainId),
                price,
                priceInUsd: manaInUsd(amount, rate),
                onPrice: (typed) => {
                  editing();
                  setPrice(typed);
                },
                priceError: short ? "You don't have enough MANA." : amount === null ? typedManaProblem(price) : undefined,
                expiresAt,
                minExpiresAt: dateInputValue(tomorrow(now())),
                maxExpiresAt: lastDateInput(now()),
                onExpiresAt: (day) => {
                  editing();
                  setExpiresAt(day);
                },
                expiresAtError: invalidDate,
                failed: !!failure,
                status: (
                  <>
                    {failure ? <WriteStatus state={failure === permit.state && isTxPending((failure.error as { cause?: unknown } | null)?.cause) ? { kind: "failed", error: new Error(stillConfirming(chainId), { cause: (failure.error as { cause: unknown }).cause }) } : failure} /> : null}
                    {balance.isError ? (
                      <Alert
                        tone="warning"
                        role="alert"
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
                        tone="warning"
                        role="alert"
                        control={
                          <Button size="sm" variant="secondary" onClick={() => void terms.refetch()}>
                            Try again
                          </Button>
                        }
                      >
                        We couldn&apos;t check your other open offers, so this one can&apos;t go out yet.
                      </Alert>
                    ) : allowance.isError ? (
                      <Alert
                        tone="warning"
                        role="alert"
                        control={
                          <Button size="sm" variant="secondary" onClick={() => void allowance.refetch()}>
                            Try again
                          </Button>
                        }
                      >
                        We couldn&apos;t check what your MANA is authorized for, so the offer can&apos;t go out yet.
                      </Alert>
                    ) : estate.retry ? (
                      <Alert
                        tone="warning"
                        role="alert"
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
                    ) : (relayed && terms.isPending) || existing.isPending ? (
                      <p role="status">Checking your other open offers…</p>
                    ) : null}
                  </>
                ),
                amount: amount === null ? undefined : formatMana(amount, { group: true }),
                // A wallet is told in the step that authorizes it.
                approval: asks ? undefined : approval,
                beyondBalance: beyond !== null && balance.isSuccess ? { total: roughly(beyond, "up"), balance: roughly(balance.data, "down"), getManaHref: WALLETS_HREF } : undefined,
                canSend: ready && !existing.isPending && !invalidDate,
                sending: write.busy ? { lead: sendingLead(sendingNow, asks, chainLabel(chainId)), steps: sendingSteps(sendingNow, contract, chainLabel(chainId)) } : undefined,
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

  if (cancelling)
    return (
      <CancelOfferDialog
        bid={cancelling}
        asset={{ category: subject.category ?? "", name: subject.name, image: subject.image, rarity: subject.rarity }}
        managed={relaysOnly}
        onClose={() => {
          setCancelling(null);
          // The page under the dialog lists the offers from its own cache.
          invalidateShopQueries('["activity-offers"');
          invalidateShopQueries('["land-bids"');
        }}
      />
    );

  if (exit && !block)
    return createPortal(
      <DialogShell title="Check your last try" titled subject={subject.name} testId="shop-offer" busy={false} onClose={onClose} phase="warned">
        <TryAgainBody
          testId="shop-offer-warned"
          check="wait"
          exit={exit}
          chainId={chainId}
          onClose={onClose}
          onRetry={() => send(failure === permit.state ? "authorize" : "all", undefined, exit)}
          onEnds={() => {
            permit.reset();
            write.reset();
          }}
        >
          <TokenAsset token={{ category: subject.category ?? "", name: subject.name, image: subject.image, rarity: subject.rarity }} price={amount === null ? null : <ShopManaAmount wei={amount} chainId={chainId} size={20} unit="hidden" />} />
        </TryAgainBody>
      </DialogShell>,
      document.body,
    );

  if (pays && step.kind === "complete")
    return createPortal(
      <DialogShell title="Make an offer" titled subject={subject.name} testId="shop-offer" busy={false} onClose={onClose} phase="pays">
        <PayFeeBody
          testId="shop-offer-pays"
          chainId={chainId}
          offer={pays}
          unavailable="Authorizing your MANA with no network fee isn't available right now, and nothing was sent."
          onLater={onClose}
          onFails={permit.fail}
          onEnds={permit.reset}
          send={(from) => send("authorize", from, pays.call.exit)}
          after={<DialogHint>This only authorizes your MANA. You sign the offer in the next step.</DialogHint>}
        >
          <TokenAsset token={{ category: subject.category ?? "", name: subject.name, image: subject.image, rarity: subject.rarity }} price={amount === null ? null : <ShopManaAmount wei={amount} chainId={chainId} size={20} unit="hidden" />} />
        </PayFeeBody>
      </DialogShell>,
      document.body,
    );

  const creatorName = subject.creator ? creator?.name?.trim() || shortAddr(subject.creator) : null;
  return (
    <ShopSendOffer
      item={{
        name: subject.name,
        image: subject.image,
        rarity: cardRarity(subject.rarity),
        creator: creatorName ? { name: creatorName, picture: creator?.picture ?? undefined } : undefined,
        detail: estate.detail,
        whole: estate.parcels !== undefined && estate.parcels > 1 ? `all ${estate.parcels} parcels of ${subject.name}` : undefined,
        ...(subject.price?.kind === "credits"
          ? { price: <ShopCreditsAmount credits={subject.price.credits} size={20} unit="hidden" /> }
          : subject.price
            ? { price: <ShopManaAmount wei={subject.price.wei} chainId={chainId} size={20} unit="hidden" />, priceInUsd: manaInUsd(subject.price.wei, rate) }
            : {}),
      }}
      step={step}
      balance={signs && balance.isSuccess ? <ShopManaAmount wei={balance.data} chainId={chainId} size={12} unit="hidden" /> : undefined}
      notice={notice}
      onClose={onClose}
    />
  );
}
