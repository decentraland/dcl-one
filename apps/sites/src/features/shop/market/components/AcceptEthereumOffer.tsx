// An email account's token on Ethereum sold to an offer, from its own address: first the marketplace's permission over the
// collection, when it is missing (AllowMarketplace), then the acceptance (market/ethereum/actions.ts `acceptOffer`), each
// with its own fee and its own confirmation. The offer is read, matched to its row and held against the chain before either
// is asked for, so an offer that can't be accepted never costs the permission. A token on sale is taken off sale first: its
// listings are read again as each is confirmed (`useOwnListing`).
import { GeneralVerified, InputWebCreatorTools, ShopAuthorizeSteps, ShopEthereumNotice, ShopManaMark } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import type { ShopEthereumRefusal } from "@dcl/one-ui";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import type { Bid } from "@shop/market/lib/api";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import type { EthereumAction } from "@shop/market/lib/ethereumActions";
import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { formatMana, parseRetypedMana, retypedManaProblem } from "@shop/model/money";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, ProcessingBody } from "../../checkout/components/CheckoutDialog";
import { useCollectionName } from "../../discovery/components/filterNames";
import { useResource } from "../../land/useResource";
import { REPORTED_LINE } from "../../detail/reportedToken";
import { useTradesOnEthereum } from "../emailTrading";
import { ethereumWalletNow } from "../ethereum/capability";
import { callAt, headAtLeast, headBlock, onceBlockIsThere } from "../ethereum/chain";
import { persistedEthereumSend } from "../ethereum/persisted";
import { pageRecords, recordsOf, unresolved, type SendRecord } from "../ethereum/records";
import { resolveRecords, rivalOf } from "../ethereum/resolve";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { acceptancesOf, purchaseKey, venueState } from "../ethereum/venue";
import { tokenReported } from "../lib/reported";
import { bounded, READ_TIMEOUT_MS } from "../lib/tx";
import { acceptablePrice, OfferClosedError, OfferConditionsError, OfferMismatchError, OfferNotYetEffectiveError, prepareAcceptance, TokenListedError } from "../purchase/bids";
import { heldOfferAccept, offerKey, reserveOfferAccept, tokenKey, type OfferReservation } from "../store/cancelledOffers";
import { AllowMarketplace } from "./AllowMarketplace";
import { useFeeUpdated } from "./feeUpdated";
import { manaNetworkOf } from "./kit";
import { forgetSold, OfferReview, useOwnListing } from "./offerReview";
import { useIsOwner, type TokenRecord } from "./TokenAction";
import { BlockedBody, DialogHint, DialogLead, TokenAsset, TokenDoneBody, tokenKind, tokenName, TokenNameText, type Block } from "./tokenDialog";
import { useEthereumAction } from "./useEthereumAction";

type Send<N extends EthereumAction["name"]> = { purchase: { kind: "action"; chainId: number; action: Extract<EthereumAction, { name: N }>; item: { name: string; kind: string; image?: string } } };
type Read = { accept: Send<"acceptOffer">; allow: { purchase: Send<"allowSales">["purchase"] & { token: { contractAddress: string; tokenId: string } } }; allowed: boolean; ended: { cause: ShopEthereumRefusal | null } | null; /** A transfer of the token that may still go through: this waits for it. */ behind?: { txUrl: string | null } };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Another offer on the token was accepted from this browser, and may still go through. */
class TokenTakenError extends Error {}

/**
 * What became of the acceptances of offers for a token that this browser keeps, when the one on screen can't be told apart
 * from them: `out`, one may still go through; `sold`, one did, and the token left the account; `over`, neither, and
 * something was sent.
 */
type Earlier = { kind: "out" | "sold" | "over"; txUrl: string | null };

/** The offer can't be accepted (`cause`), and offers for the token were accepted from this browser. */
class AcceptedEarlierError extends Error {
  constructor(
    readonly earlier: Earlier,
    override readonly cause: unknown,
  ) {
    super("an offer for the token was accepted from this browser");
  }
}

/** `Earlier` for the token, as the chain says it now; null when this browser keeps no acceptance of it. */
async function earlierOf(token: TokenRecord, account: string, env?: EthereumPurchaseEnv): Promise<Earlier | null> {
  const chainId = token.chainId as EthereumChainId;
  const mine = (records: readonly SendRecord[]) => acceptancesOf(records, chainId, token.contractAddress, token.tokenId).filter((r) => r.outcome !== "refused");
  const kept = (env?.records ?? pageRecords).show(account);
  if (mine(kept).length === 0) return null;
  const sent = mine(await resolveRecords(chainId, account, kept, Date.now()));
  const out = sent.find(unresolved);
  if (out) return { kind: "out", txUrl: explorerTxUrl(chainId, out.hash) };
  const sold = sent.find((r) => r.outcome === "success");
  // The token may have come back since: only its owner now says that it was sold. Read no earlier than the sale.
  if (sold && (await ownerSince(chainId, token, BigInt(sold.block ?? 0))) !== account.toLowerCase()) return { kind: "sold", txUrl: explorerTxUrl(chainId, sold.hash) };
  return { kind: "over", txUrl: null };
}

async function ownerSince(chainId: EthereumChainId, token: TokenRecord, floor: bigint): Promise<string> {
  const block = await headAtLeast(chainId, floor, pause);
  if (block === null) throw new Error("no node has the block of the sale yet");
  const owner = await onceBlockIsThere(() => callAt(chainId, block, { address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] }), pause);
  return String(owner).toLowerCase();
}

/** The acceptances read on this page, by account and offer: one that was sent is followed even once its offer can't be read. */
const readHere = new Map<string, Pick<Read, "accept" | "allow">>();

const wasSent = (account: string, accept: Read["accept"], chainId: EthereumChainId, env?: EthereumPurchaseEnv) =>
  persistedEthereumSend(account, accept.purchase, chainId, env?.records)?.some((record) => record.outcome === undefined || record.outcome === "success") ?? false;

/**
 * The offer as signed, matched to `bid`, with what the chain says of it and of the permission it needs, at one block, and
 * whether its token is on sale (`refuseListed`, which throws then).
 */
async function readOffer(bid: Bid, token: TokenRecord, account: string, refuseListed: () => Promise<void>, env?: EthereumPurchaseEnv): Promise<Read> {
  const refused = async (cause: unknown) => {
    const earlier = await bounded(earlierOf(token, account, env), READ_TIMEOUT_MS);
    return earlier && new AcceptedEarlierError(earlier, cause);
  };
  const read = await readNow(bid, token, account, refuseListed, env).catch(async (error: unknown) => {
    throw (settled(error) && (await refused(error))) || error;
  });
  const earlier = read.ended && (await refused(read.ended.cause));
  if (earlier) throw earlier;
  return read;
}

async function readNow(bid: Bid, token: TokenRecord, account: string, refuseListed: () => Promise<void>, env?: EthereumPurchaseEnv): Promise<Read> {
  const chainId = token.chainId as EthereumChainId;
  const key = `${account.toLowerCase()}|${tokenKey(token)}|${offerKey(bid)}`;
  // One this browser sent already is followed to its end, whatever became of the offer since: it may have expired meanwhile.
  const earlier = readHere.get(key);
  if (earlier && wasSent(account, earlier.accept, chainId, env)) return { ...earlier, allowed: true, ended: null };
  const item = { name: tokenName(token), kind: tokenKind(token), image: token.image || undefined };
  const sendOf = (action: Read["accept"]["purchase"]["action"]): Read["accept"] => ({ purchase: { kind: "action", chainId, action, item } });
  // The same after a reload: the record is looked for before the offer is refused, for its date for one.
  let sent = false;
  const { accept, allow } = await bounded(prepareAcceptance(bid, token, account, (action) => (sent = wasSent(account, sendOf(action), chainId, env))), READ_TIMEOUT_MS);
  const read = { accept: sendOf(accept), allow: { purchase: { kind: "action" as const, chainId, action: allow, token: { contractAddress: token.contractAddress, tokenId: token.tokenId }, item } } };
  readHere.set(key, read);
  if (sent) return { ...read, allowed: true, ended: null };
  // Another offer's acceptance, or a transfer, may still take the token: this one would revert then, its fee paid.
  const rival = await rivalOf(chainId, account, (env?.records ?? pageRecords).show(account), purchaseKey(read.accept.purchase, chainId), Date.now());
  if (rival?.earlierTransfer) return { ...read, allowed: false, ended: null, behind: { txUrl: explorerTxUrl(chainId, rival.hash) } };
  if (rival) throw new TokenTakenError();
  const offer = await venueState({ kind: "action", action: accept }, account, chainId, await headBlock(chainId), pause);
  if (offer.kind === "ended") return { ...read, allowed: false, ended: { cause: offer.cause } };
  await bounded(refuseListed(), READ_TIMEOUT_MS);
  if (offer.kind === "live") return { ...read, allowed: true, ended: null };
  // Its permission is asked for only when it is all the offer lacks.
  if (offer.kind === "unknown" && offer.needs === "permission") {
    // The permission has a fee of its own, and the sale would be refused after it.
    const reported = await tokenReported(token);
    return { ...read, allowed: false, ended: reported ? { cause: "reported" } : null };
  }
  throw new Error("the offer couldn't be read");
}

type Props = { token: TokenRecord; bid: Bid; /** Reported as stolen: nothing more is sent, and what went out is still followed. */ reported?: boolean; onClose: () => void; env?: EthereumPurchaseEnv };

export function AcceptEthereumOffer(props: Props) {
  return typeof document === "undefined" ? null : createPortal(<Offer {...props} />, document.body);
}

function Offer({ token, bid, reported = false, onClose, env }: Props) {
  const { account } = useShopWallet();
  const [openedAs] = useState(account);
  const [allowed, setAllowed] = useState(false);
  const asked = useRef(false);
  const capable = useTradesOnEthereum(token);
  const owner = useIsOwner(token);
  const { block: listed, refuseListed } = useOwnListing(token, openedAs);
  const read = useResource(openedAs && isEthereumChain(token.chainId) ? () => readOffer(bid, token, openedAs, refuseListed, env) : null, [openedAs, bid.id, bid.tradeId, bid.price]);
  const offer = read.data;
  // Once the listing that ended the read is gone, the offer is read again: that read has nothing of it to review.
  const cleared = !listed && read.status === "error" && read.error instanceof TokenListedError;
  const { reload } = read;
  useEffect(() => {
    if (cleared) reload();
  }, [cleared, reload]);
  // What was read first is what is reviewed: it is never swapped under a step on its way.
  const named = <TokenNameText token={token} />;
  const again = (
    <DialogButton variant="primary" onClick={read.reload}>
      Try again
    </DialogButton>
  );
  if (offer && !offer.ended && (offer.allowed || allowed)) return <Accept token={token} bid={bid} reported={reported} reviewed={offer.accept} authorized={allowed || asked.current} moved={account !== openedAs} capable={capable} onClose={onClose} env={env} />;
  if (offer?.behind) return <ShopEthereumNotice forOffers reason="waits" txUrl={offer.behind.txUrl} onRetry={read.reload} onClose={onClose} />;
  const earlier = read.status === "error" && read.error instanceof AcceptedEarlierError ? earlierBlock(read.error.earlier) : null;
  const block: Block | null =
    // Before whose token it is: once its sale went through it is somebody else's.
    earlier && account === openedAs
      ? earlier
      : account !== openedAs || (!owner && !(read.status === "loading" && !offer))
        ? { text: <>This account isn&apos;t the one that was accepting the offer for {named}. Open the offer again.</> }
        : reported
          ? { text: REPORTED_LINE }
          : !capable
            ? { text: <>Accepting offers from this account isn&apos;t available right now.</> }
            : read.status === "error" && settled(read.error)
              ? { text: whyNot(read.error) }
              : offer?.ended
                ? { text: endedText(offer.ended.cause) }
                : (listed ?? (read.status === "error" && !cleared ? { text: whyNot(read.error), action: again } : null));
  // As it is once the seller allows it: an offer that ended meanwhile, or a token put on sale, is read again, and says why, and
  // nothing is paid for it.
  const stillNeeded = async () => {
    const now = await readOffer(bid, token, openedAs!, refuseListed, env).catch(() => null);
    if (now && !now.allowed && !now.ended && !now.behind) return true;
    read.reload();
    return false;
  };
  const shell = (
    <DialogShell title="Accept offer" subject={tokenName(token)} testId="shop-accept" busy={false} onClose={onClose} phase="review" status="">
      {block ? <BlockedBody asset={<TokenAsset token={token} />} block={block} onClose={onClose} testId="shop-accept-blocked" /> : <ProcessingBody text="Checking the offer…" />}
    </DialogShell>
  );
  // Once asked for, a permission on its way stays on screen whatever stops the next one.
  if (offer && !offer.ended && !block) asked.current = true;
  if (offer && !offer.ended && asked.current) return <AllowMarketplace token={token} reviewed={offer.allow} title="Accept offer" action="Accept" blocked={block && shell} beforeAllow={stillNeeded} onAllowed={() => setAllowed(true)} onClose={onClose} env={env} />;
  return shell;
}

const UNREAD = "We couldn't check this offer. Try again in a moment.";

const ENDED: Partial<Record<string, string>> = {
  "offer-ended": "This offer is no longer available.",
  "bidder-short": "The buyer can't pay this offer right now.",
  moved: "This isn't in your account anymore.",
};

/** `text`, and that nothing was sent unless an acceptance of an offer for the token was (`sent`). */
const refusal = (text: string, sent: boolean) => (sent ? text : `${text} Nothing was sent.`);

const endedText = (cause: string | null, sent = false): ReactNode => (cause === "reported" ? REPORTED_LINE : refusal(ENDED[cause ?? ""] ?? "This offer can't be accepted right now.", sent));

/** An acceptance that may still go through, or that did, takes the place of why this offer can't be accepted. */
function earlierBlock({ kind, txUrl }: Earlier): Block | null {
  if (kind === "over") return null;
  return {
    text: kind === "out" ? "You accepted an offer for this item, and it may still go through. Check the transaction to see how it ends." : "You already accepted an offer for this item, and it went through.",
    informs: kind === "sold",
    closeLabel: "Close",
    action: txUrl ? (
      <DialogLinkButton variant="primary" href={txUrl} target="_blank" rel="noreferrer">
        View transaction
      </DialogLinkButton>
    ) : undefined,
  };
}

/** Whether reading it again would say the same. */
const settled = (error: unknown): boolean => error instanceof AcceptedEarlierError || error instanceof OfferClosedError || error instanceof OfferConditionsError || error instanceof OfferMismatchError;

function whyNot(error: unknown, sent = false): ReactNode {
  if (error instanceof AcceptedEarlierError) return error.cause instanceof Error ? whyNot(error.cause, true) : endedText(error.cause as string | null, true);
  if (error instanceof OfferClosedError) return endedText("offer-ended", sent);
  if (error instanceof OfferConditionsError) return "This offer has conditions the Shop can't meet, so it can't be accepted here.";
  if (error instanceof OfferMismatchError) return refusal("This offer changed since this page loaded, or can't be checked, so it can't be accepted.", sent);
  if (error instanceof TokenTakenError) return "You accepted another offer for this item, and it may still go through. Check how it ends first.";
  if (error instanceof OfferNotYetEffectiveError) return "This offer isn't in effect yet. Try again in a few minutes.";
  return UNREAD;
}

/** The dialog each lock is open in: one closed meanwhile doesn't let go what another took over. */
const openIn = new WeakMap<OfferReservation, object>();

function Accept({ token, bid, reported = false, reviewed, authorized, moved, capable, onClose, env }: Props & { reviewed: Send<"acceptOffer">; /** This dialog asked for the permission first, so the sale is the second step. */ authorized: boolean; moved: boolean; capable: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const [seller] = useState(account);
  const [typed, setTyped] = useState("");
  const [taken, setTaken] = useState(false);
  const name = tokenName(token);
  const price = acceptablePrice(bid);
  const collectionName = useCollectionName(bid.contractAddress);
  const { block: listed, refuseListed } = useOwnListing(token, seller);
  const stopped = reported || listed !== null;
  // Read again right before it is signed, as the page knows it then.
  const stoppedNow = useRef(stopped);
  useLayoutEffect(() => {
    stoppedNow.current = stopped;
  }, [stopped]);
  const goesOn = () => !stoppedNow.current;
  const [checking, setChecking] = useState(false);
  const [unread, setUnread] = useState(false);
  const { view, done, under, close, screen, buying, fee, ready } = useEthereumAction({ reviewed, account, purpose: "accept", done: "sold", feeTestId: "shop-accept-fee", onClose, env, onConfirmFee: () => follow("confirmFeeWith"), checking, stopped });
  const updated = useFeeUpdated({ ready: ready && !stopped, busy: view.busy && !stopped, buying });

  // No other offer on this token is accepted from this page while this one may still go through.
  const hold = useRef<OfferReservation | null>(null);
  const out = view.busy || view.mustStayOpen || view.send?.kind === "sending" || view.send?.kind === "unconfirmed";
  const latest = useRef(out);
  const closed = useRef(false);
  latest.current = out;
  // Waiting for its new fee it sent nothing, and confirming that fee sends it: the lock stays until the dialog closes.
  const feeMoved = useRef(false);
  feeMoved.current = view.send?.kind === "fee-moved";
  const [self] = useState(() => ({}));
  const letGo = () => {
    hold.current?.release();
    hold.current = null;
  };
  const failed = view.send?.kind === "failed";
  /** Confirms it, or its new fee, once its token is read as not on sale, and lets the lock go if nothing went. */
  const follow = (send: "confirmWith" | "confirmFeeWith") => {
    const key = purchaseKey(reviewed.purchase, token.chainId as EthereumChainId);
    const since = Date.now();
    // The wallet and the review of the press, not of when the reading ends.
    const wallet = account ? ethereumWalletNow(account) : null;
    const review = view.review;
    const confirm = async () => {
      setChecking(true);
      try {
        await bounded(refuseListed(), READ_TIMEOUT_MS);
      } catch (error) {
        setUnread(!(error instanceof TokenListedError));
        return;
      } finally {
        setChecking(false);
      }
      if (closed.current || !goesOn()) return;
      await (send === "confirmWith" ? view.confirmWith(wallet, review, updated.onUpdated, goesOn) : view.confirmFeeWith(wallet, goesOn));
    };
    updated.press();
    void confirm().finally(() => {
      // Nothing went: the review is there again. Closed meanwhile, only a record of the try says that it may have gone.
      const went = closed.current ? recordsOf((env?.records ?? pageRecords).show(account ?? ""), key).some((r) => r.sentAt >= since) : latest.current || feeMoved.current;
      if (!went && !(closed.current && hold.current && openIn.has(hold.current))) letGo();
    });
  };
  useEffect(() => {
    // Opened again while its acceptance may still go through: this dialog ends the lock the earlier one left.
    hold.current ??= heldOfferAccept(tokenKey(token), offerKey(bid));
    if (hold.current) openIn.set(hold.current, self);
    closed.current = false;
    return () => {
      closed.current = true;
      if (hold.current && openIn.get(hold.current) === self) openIn.delete(hold.current);
      if (!latest.current) letGo();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (failed) letGo();
  }, [failed]);
  useEffect(() => {
    if (!done) return;
    (hold.current ?? reserveOfferAccept(tokenKey(token)))?.sent();
    hold.current = null;
    latest.current = true;
    if (seller) forgetSold(qc, seller, token);
    // Once, as it ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);

  if (done)
    return (
      <DialogShell title="Offer accepted!" titleIcon={<GeneralVerified size={32} />} subject={name} testId="shop-accept" busy={false} onClose={onClose} phase="done" status={`Offer accepted. ${name} is on its way to its new owner.`}>
        <TokenDoneBody testId="shop-accept-done" text={`You sold ${name}${price === null ? "" : ` for ${formatMana(price, { group: true })} MANA`}. Any fees and royalties came out of that amount before it reached your account.`}>
          <DialogCtas stack>
            {view.txUrl ? (
              <DialogLinkButton variant="secondary" href={view.txUrl} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
            <DialogButton variant="primary" onClick={() => navigate(myItemsRouteFor([token.category]))}>
              Go to my items
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      </DialogShell>
    );
  // Waiting for its new fee it sent nothing, so what stops it takes its place there too; not of ETH being bought.
  if (screen && !((stopped || unread) && !buying && view.send?.kind === "fee-moved")) return screen;
  const block: Block | null =
    moved && !under
      ? { text: <>This account isn&apos;t the one that was accepting the offer for <TokenNameText token={token} />. Open the offer again.</> }
      : reported
        ? { text: REPORTED_LINE }
        : !capable
          ? { text: <>Accepting offers from this account isn&apos;t available right now.</> }
          : taken
            ? { text: <>Another offer for <TokenNameText token={token} /> is being accepted from this page. Check how it ends first.</> }
            : price === null
              ? { text: "We can't read this offer's price, so it can't be accepted." }
              : (listed ??
                (unread
                  ? {
                      text: UNREAD,
                      action: (
                        <DialogButton variant="primary" onClick={() => setUnread(false)}>
                          Try again
                        </DialogButton>
                      ),
                    }
                  : null));
  const shell = { title: "Accept offer", subject: name, testId: "shop-accept", onClose: close, phase: "review", status: "" };
  if (block || price === null)
    return (
      <DialogShell {...shell} busy={false}>
        <BlockedBody asset={<TokenAsset token={token} />} block={block!} onClose={close} testId="shop-accept-blocked" />
      </DialogShell>
    );
  // The amount as the review shows it, such as `1,234.5`, may be typed back so.
  const confirmed = parseRetypedMana(typed) === price;
  const confirm = () => {
    hold.current ??= reserveOfferAccept(tokenKey(token), { offer: offerKey(bid), purchase: purchaseKey(reviewed.purchase, token.chainId as EthereumChainId) });
    if (!hold.current) return setTaken(true);
    openIn.set(hold.current, self);
    follow("confirmWith");
  };
  return (
    <DialogShell {...shell} busy={view.busy} tall titled={authorized}>
      {authorized ? (
        <ShopAuthorizeSteps
          label="The sale's steps"
          action="Accept"
          settingsHref={null}
          at="action"
          title="Accept the offer"
          lead={<>Authorized. Confirm to sell <TokenNameText token={token} /> for {formatMana(price, { group: true })} MANA.</>}
          unless="accept this offer"
        />
      ) : null}
      <DialogBody testId="shop-accept-confirm">
        {authorized ? null : (
          <>
            <DialogLead>Review the offer before accepting. This action can&apos;t be undone.</DialogLead>
            <TokenAsset token={token} />
          </>
        )}
        <OfferReview token={token} bid={bid} price={price} collectionName={collectionName} contract={{ name: "Decentraland Marketplace", address: reviewed.purchase.action.args.marketplace }} managed />
        {fee}
        {view.review?.replaces ? <DialogHint testId="shop-accept-replaces">An earlier sale or transfer of this item hasn&apos;t shown up on the network. Accepting this offer replaces it, but the earlier one could still go through instead.</DialogHint> : null}
        <InputWebCreatorTools
          label="Enter the offer amount to confirm"
          inputMode="decimal"
          autoComplete="off"
          value={typed}
          leadingIcon={<ShopManaMark network={manaNetworkOf(bid.chainId)} size={20} tip={false} />}
          error={retypedManaProblem(typed)}
          onChange={(event) => setTyped(event.target.value)}
        />
        {updated.line}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={close} disabled={view.busy}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" disabled={!confirmed || !ready || checking} onClick={confirm}>
            Accept offer
          </DialogButton>
        </DialogCtas>
        {view.review ? <DialogHint>No wallet pop-up: confirming here sends it from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
