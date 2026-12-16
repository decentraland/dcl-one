// An email account's offer on a token on Ethereum, from its own address: the offer dialog's form with the MANA and the ETH
// it needs, the approval when one is due, then the signature and the post. The approval, its fee and its states are the
// purchase store's (market/ethereum); the order of the steps is purchase/ethereumOffer.ts; this holds the screen.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLinkClickHandler } from "react-router";

import { Alert, Button, cardRarity, ShopEthereumSend, ShopManaAmount, ShopSendOffer, type ShopSendOfferItem, type ShopSendOfferStep } from "@dcl/one-ui";
import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { useProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isShopApiError } from "@shop/api/client";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { invalidateShopQueries, peekShopQuery } from "@shop/discovery/queryCache";
import { landData } from "@shop/land/api";
import { landCategoryOf } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { fetchBidsByAsset, type Bid } from "@shop/market/lib/api";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { chainLabel } from "@shop/model/chain";
import { formatMana, parseManaWei, type ManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useManaRate } from "../../credits/hooks";
import { useEthereumFunding } from "../../mana/useEthereumFunding";
import { oneAtATime, TurnTakenError } from "../ethereum/lock";
import { useEthereumPurchase, type EthereumPurchaseEnv, type EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { createBidTrade, postTrade, type TradeCreation } from "../lib/trades";
import { dateInputMs, dateInputValue } from "../pages/tokenActionUi";
import { DEFAULT_ETHEREUM_BID_DAYS } from "../purchase/bids";
import { OfferRefusedError, OfferStoppedError, sendAgain, sendEthereumOffer, type EthereumOfferEnd } from "../purchase/ethereumOffer";
import { readOpenOffers } from "../purchase/offerAllowance";
import { useCancelledOffers } from "../store/cancelledOffers";
import { CancelEthereumOffer } from "./CancelEthereumOffer";
import { formatDate, LoadFailure, shortAddr, useShopProvider } from "./kit";
import { manaInUsd, priceProblem, roughly, tomorrow, typedMana, WALLETS_HREF, type BidSubject } from "./OfferDialog";

const DAY = 86_400_000;
/** How long the typing has to rest before the fee is worked out for what was typed. */
const TYPING_REST_MS = 400;

export const EXPIRY_NOTE = `Offers last ${DEFAULT_ETHEREUM_BID_DAYS} days unless you pick another date. Your MANA stays in your account until the seller accepts. Cancelling sooner costs a network fee.`;

const CHANGED = "Your open offers changed, so nothing was sent. Check the amounts and send the offer again.";

type TokenSubject = BidSubject & { target: { tokenId: string } };
type Stage = { kind: "form"; error?: string } | { kind: "busy"; text: string } | { kind: "unsure"; trade: TradeCreation; error?: string } | { kind: "sent" };

/** Each opening of the dialog keeps the parcels it read to itself. */
let openings = 0;

/** `value`, once it has stayed the same for `ms`. */
function useRested<T>(value: T, ms: number): T {
  const [rested, setRested] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setRested(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return rested;
}

function failureText(error: unknown): string {
  if (error instanceof OfferStoppedError || error instanceof TurnTakenError) return error.message;
  // The node's own refusal says what is wrong with the offer.
  if (error instanceof OfferRefusedError) return error.status === 409 ? "You already have an offer on this. Nothing else was sent." : `${error.message} The offer wasn't sent.`;
  return error instanceof Error && error.message && !isShopApiError(error) ? error.message : "The offer couldn't be sent. Try again in a moment.";
}

type Parcels = readonly { x: number; y: number }[];

/** The parcels of the Estate's page under the dialog, as it shows them; null when it hasn't read them, as by a direct link. */
function parcelsOnPage(contractAddress: string, tokenId: string): Parcels | null {
  const page = peekShopQuery<Parameters<typeof landData>[0] | null>(["land-token", contractAddress.toLowerCase(), tokenId], Infinity);
  const land = page ? landData(page) : null;
  return land?.kind === "estate" ? land.parcels : null;
}

/** The parcels of an Estate, by the index, for a dialog opened before its page read them. */
async function readParcels(contractAddress: string, tokenId: string): Promise<Parcels> {
  const row = (await shopClient().market.nfts({ contractAddress: contractAddress.toLowerCase(), tokenId, first: 1 })).data[0];
  const land = row ? landData(row) : null;
  if (land?.kind !== "estate") throw new Error("This Estate couldn't be read.");
  return land.parcels;
}

export function EthereumOffer({ subject, isOwner, onClose, now = Date.now, env, restMs = TYPING_REST_MS }: { subject: TokenSubject; isOwner: boolean; onClose(): void; now?: () => number; env?: EthereumPurchaseEnv; restMs?: number }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  const cancelled = useCancelledOffers();
  const { target } = subject;
  const chainId = target.chainId;
  const spender = latestOffChainMarketplace(chainId).address;
  const provider = useShopProvider({ managed: true });
  const attempts = useReviewAttempts(isOwner || !account);
  const closed = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    closed.current = stop;
    return () => stop.abort(new OfferStoppedError("The offer dialog was closed."));
  }, []);

  const mineRead = {
    queryKey: ["bids-by-asset", target.contractAddress, "token", target.tokenId, account],
    queryFn: () => fetchBidsByAsset(shopClient(), target, { bidder: account!, first: 1 }),
  };
  const mine = useQuery({ ...mineRead, enabled: !isOwner && !!account });
  const openRead = { queryKey: ["open-offers", chainId, account], queryFn: () => readOpenOffers({ account: account!.toLowerCase(), chainId, spender }) };
  const open = useQuery({ ...openRead, enabled: !isOwner && !!account, staleTime: 30_000 });
  const estate = landCategoryOf(target.contractAddress)?.category === "estate";
  // The offer is for the parcels the buyer saw as the dialog opened, and no others: they are never read again while it is open.
  const [onPage] = useState(() => (estate ? parcelsOnPage(target.contractAddress, target.tokenId) : null));
  const [opening] = useState(() => ++openings);
  const parcels = useQuery({
    queryKey: ["offer-estate", target.contractAddress, target.tokenId, opening],
    queryFn: () => readParcels(target.contractAddress, target.tokenId),
    enabled: estate && !isOwner,
    initialData: onPage ?? undefined,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const creator = useProfile(subject.creator ?? null);
  const rate = useManaRate().data;

  const [price, setPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_ETHEREUM_BID_DAYS * DAY));
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [cancelling, setCancelling] = useState<Bid | null>(null);
  const amount = useMemo(() => typedMana(price), [price]);
  const rested = useRested(amount, restMs);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = !(expiresAtMs > now());
  const existing = mine.data?.results[0] ?? null;
  // Cancelled on the chain, while the node still lists it: it takes no other offer on this until it knows.
  const gone = !!existing?.tradeId && cancelled.has(existing.tradeId);

  const openWei = open.isSuccess ? open.data : null;
  const kind = landCategoryOf(target.contractAddress)?.category === "estate" ? "Estate" : landCategoryOf(target.contractAddress) ? "LAND" : "Token";
  const asksFor = rested !== null && openWei !== null && !existing && !isOwner;
  const purchase = useMemo<EthereumPurchase | null>(
    () => (asksFor ? { kind: "offer", chainId, open: openWei!, price: rested!, item: { name: subject.name, kind, image: subject.image } } : null),
    [asksFor, chainId, openWei, rested, subject.name, subject.image, kind],
  );
  const view = useEthereumPurchase(purchase, env);
  const latest = useRef<EthereumPurchaseView>(view);
  latest.current = view;
  // The approval is one per account: its store may still hold what it read for another offer.
  const asked = useRef(false);
  useEffect(() => {
    if (purchase === null || asked.current) return;
    asked.current = true;
    void latest.current.refresh();
  }, [purchase]);
  useLeaveHold(view.mustStayOpen);

  const settled = amount !== null && amount === rested && purchase !== null;
  const covered = settled && view.done?.kind === "approved";
  const pays = settled && !covered && view.review !== null;
  const funds = view.funds;
  const enoughMana = funds !== "checking" && funds.mana.balance !== null && funds.mana.balance >= funds.mana.needed;
  const enoughEth = funds !== "checking" && funds.eth !== null && funds.eth.balance !== null && funds.eth.balance >= funds.eth.maxFee;
  const ready = settled && enoughMana && (covered || (pays && enoughEth)) && !invalidDate && (!estate || parcels.isSuccess);
  const busy = stage.kind === "busy";
  // Over the form, or where the network fee moved past the ETH there is: never over something being sent.
  const funding = useEthereumFunding({
    account: isOwner || existing ? null : account,
    free: view.send ? view.send.kind === "fee-moved" : stage.kind === "form",
    refresh: () => void latest.current.refresh(),
  });

  /** What the offer rests on, read again: no other offer of the account on it, the same open ones, its date and its Estate. */
  const check = async (): Promise<`0x${string}` | undefined> => {
    if (!(expiresAtMs > now())) throw new OfferStoppedError("The expiration date has already passed. Nothing was sent.");
    const [own, total] = await Promise.all([qc.fetchQuery({ ...mineRead, staleTime: 0 }), qc.fetchQuery({ ...openRead, staleTime: 0 })]).catch(() => {
      throw new OfferStoppedError("We couldn't check your other offers. Nothing was sent; try again in a moment.");
    });
    if (own.total > 0) throw new OfferStoppedError("You already have an offer on this, so nothing was sent.");
    if (total !== openWei) throw new OfferStoppedError(CHANGED);
    if (!estate) return undefined;
    const held = await readEstateAsShown(rpcReader(chainId), target.contractAddress, target.tokenId, parcels.data ?? [], closed.current!.signal).catch(() => {
      throw new OfferStoppedError("We couldn't read this Estate's parcels. Nothing was sent; try again in a moment.");
    });
    if (!held.asShown) throw new OfferStoppedError("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was sent.");
    return held.fingerprint;
  };

  const finish = (end: EthereumOfferEnd) => {
    if (end.kind === "stopped") return setStage({ kind: "form" });
    void qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
    void qc.invalidateQueries({ queryKey: ["bids-by-address"] });
    void qc.invalidateQueries({ queryKey: ["open-offers"] });
    invalidateShopQueries('["activity-offers"');
    invalidateShopQueries('["land-bids"');
    setStage(end.kind === "sent" ? { kind: "sent" } : { kind: "unsure", trade: end.trade });
  };

  /** `approve`: how the approval is confirmed, at the fee on screen; null when none is due. */
  const send = (approve: (() => Promise<boolean>) | null) => {
    if (!account || !provider || amount === null || busy) return;
    const review = attempts.begin();
    const priceWei = amount;
    let fingerprint: `0x${string}` | undefined;
    setStage({ kind: "busy", text: "Checking your offer…" });
    void sendEthereumOffer({
      account,
      chainId,
      turn: oneAtATime,
      closed: closed.current!.signal,
      check: async () => {
        fingerprint = await check();
      },
      approve,
      covered: async () => {
        setStage({ kind: "busy", text: "Signing and publishing your offer…" });
        return latest.current.refresh();
      },
      sign: () => {
        const confirmed = confirmIntent({
          kind: "bid",
          account,
          chainId,
          asset: { kind: "token", contract: target.contractAddress, tokenId: BigInt(target.tokenId), ...(fingerprint ? { extra: fingerprint } : {}) },
          priceWei,
          expiresAtMs,
        });
        return createBidTrade({ provider: intentProvider(provider, confirmed, () => review.live()), review, asset: target, priceWei, expiresAtMs, fingerprint });
      },
      post: (trade) => postTrade(trade, { review }),
    }).then(finish, (error: unknown) => {
      if (closed.current!.signal.aborted) return;
      setStage({ kind: "form", error: failureText(error) });
      // From the fee that moved: the form takes its place, with a review of its own.
      if (latest.current.send) void latest.current.refresh();
    });
  };

  const postAgain = (trade: TradeCreation) => {
    if (!account) return;
    setStage({ kind: "busy", text: "Checking whether your offer is out…" });
    void sendAgain({
      account,
      chainId,
      turn: oneAtATime,
      closed: closed.current!.signal,
      trade,
      isOut: async () => (await qc.fetchQuery({ ...mineRead, staleTime: 0 })).total > 0,
      post: (signed) => postTrade(signed),
    }).then(finish, (error: unknown) => {
      if (closed.current!.signal.aborted) return;
      // Only the node's refusal of this very offer says that it isn't out.
      if (error instanceof OfferRefusedError) return setStage({ kind: "form", error: failureText(error) });
      setStage({ kind: "unsure", trade, error: error instanceof TurnTakenError ? error.message : "We couldn't check, so it may still be out. Try again in a moment." });
    });
  };

  const myOffersHref = `${shopPath("myItems")}?section=bids`;
  const openMyOffers = useLinkClickHandler<HTMLAnchorElement>(myOffersHref);
  const close = () => {
    if (!view.mustStayOpen) onClose();
  };

  if (cancelling) return <CancelEthereumOffer bid={cancelling} item={{ name: subject.name, kind, image: subject.image }} onClose={() => setCancelling(null)} env={env} />;
  if (funding.dialog) return funding.dialog;
  // The approval's own states: on its way, a fee that rose, turned down, not confirmed.
  if (view.send && (stage.kind === "busy" || (stage.kind === "form" && !stage.error)))
    return (
      <ShopEthereumSend
        purpose="offer"
        state={view.send}
        txUrl={view.txUrl}
        usd={view.usd}
        busy={view.busy}
        onConfirmFee={() => send(() => latest.current.confirmFee())}
        onBuyEth={view.send.kind === "fee-moved" ? funding.onBuyEth : undefined}
        ethOnItsWay={funding.onItsWay.eth}
        onTryAgain={view.tryAgain ?? undefined}
        onCheckAgain={view.send.kind === "unconfirmed" && !view.tryAgain ? () => void view.refresh() : undefined}
        onClose={close}
      />
    );

  const creatorName = subject.creator ? creator?.name?.trim() || shortAddr(subject.creator) : null;
  const item: ShopSendOfferItem = {
    name: subject.name,
    image: subject.image,
    rarity: cardRarity(subject.rarity),
    creator: creatorName ? { name: creatorName, picture: creator?.picture ?? undefined } : undefined,
    detail: parcels.data ? `Estate · ${parcels.data.length} ${parcels.data.length === 1 ? "parcel" : "parcels"}` : undefined,
    ...(subject.price?.kind === "mana" ? { price: <ShopManaAmount wei={subject.price.wei} chainId={chainId} size={20} />, priceInUsd: manaInUsd(subject.price.wei, rate) } : {}),
  };
  const again = (onClick: () => void, label = "Try again") => (
    <Button size="sm" variant="secondary" onClick={onClick}>
      {label}
    </Button>
  );
  const total = openWei !== null && amount !== null ? ((openWei + amount) as ManaWei) : null;
  const step: ShopSendOfferStep =
    stage.kind === "sent"
      ? { kind: "sent", myOffers: { href: myOffersHref, onClick: openMyOffers }, onContinue: onClose }
      : stage.kind === "unsure"
        ? {
            kind: "message",
            message: (
              <Alert tone="warning" title="Your offer may be out" control={again(() => postAgain(stage.trade), "Check again")}>
                It was signed and sent, and no answer came. {stage.error ?? "Check again: if it isn't out, the same offer is sent once more."}
              </Alert>
            ),
          }
        : isOwner
          ? { kind: "message", message: <p role="alert">You own {subject.name}, so you can&apos;t make an offer on it.</p> }
          : existing && gone
            ? {
                kind: "message",
                message: (
                  <Alert tone="info" title="Your offer was cancelled" control={again(() => void mine.refetch(), "Check again")}>
                    The Shop can take a few minutes to see it. After that you can make another one.
                  </Alert>
                ),
              }
            : existing
            ? {
                kind: "message",
                message: (
                  <Alert tone="info" title="You already have an offer on this" control={again(() => setCancelling(existing), "Cancel it")}>
                    {formatMana(parseManaWei(existing.price) ?? (0n as ManaWei), { group: true })} MANA, until {formatDate(existing.expiresAt)}. To make another one, cancel it first or let it expire.
                  </Alert>
                ),
              }
            : {
                kind: "form",
                network: "ethereum",
                price,
                priceInUsd: manaInUsd(amount, rate),
                onPrice: setPrice,
                priceError: amount === null ? priceProblem(price) : undefined,
                expiresAt,
                minExpiresAt: dateInputValue(tomorrow(now())),
                onExpiresAt: setExpiresAt,
                expiresAtError: expiresAt === "" ? "Choose an expiration date." : invalidDate ? "Choose a date after today." : undefined,
                expiryNote: EXPIRY_NOTE,
                ethereum: amount === null || openWei === null ? undefined : covered && enoughMana ? { kind: "covered" } : { kind: "pays", funds: settled ? funds : "checking", address: account ?? undefined, onBuyMana: funding.onBuyMana, onBuyEth: funding.onBuyEth, onItsWay: funding.onItsWay, onRetry: () => void view.refresh() },
                status: (
                  <>
                    {busy ? <p role="status">{stage.text}</p> : null}
                    {stage.kind === "form" && stage.error ? <Alert tone="error">{stage.error}</Alert> : null}
                    {view.waitsForAnother ? (
                      <Alert tone="info" control={again(() => void view.refresh(), "Check again")}>
                        Another purchase or offer of yours is still on its way. You can send this one once it ends.
                      </Alert>
                    ) : null}
                    {view.historyBlocked ? <Alert tone="error">This browser can&apos;t keep track of what you send, so nothing can be sent from it. Allow site data for this page, or use another browser.</Alert> : null}
                    {open.isError ? (
                      <Alert tone="error" control={again(() => void open.refetch())}>
                        We couldn&apos;t check your other open offers, so this one can&apos;t go out yet.
                      </Alert>
                    ) : null}
                    {parcels.isError ? (
                      <Alert tone="error" control={again(() => void parcels.refetch())}>
                        We couldn&apos;t read this Estate&apos;s parcels, so the offer can&apos;t go out yet.
                      </Alert>
                    ) : null}
                  </>
                ),
                busy,
                // Every open offer can't be paid out of this balance: it can still go out, and says so.
                beyondBalance:
                  settled && total !== null && funds !== "checking" && funds.mana.balance !== null && funds.mana.balance >= amount && total > funds.mana.balance
                    ? { total: roughly(total, "up"), balance: roughly(funds.mana.balance as ManaWei, "down"), getManaHref: WALLETS_HREF }
                    : undefined,
                amount: amount === null ? undefined : formatMana(amount, { group: true }),
                approval:
                  pays && total !== null && amount !== null && openWei !== null
                    ? {
                        total: formatMana(total, { group: true }),
                        parts: openWei > 0n ? { offer: formatMana(amount, { group: true }), others: formatMana(openWei, { group: true }) } : undefined,
                        contract: { name: latestOffChainMarketplace(chainId).name, href: explorerAddressUrl(chainId, spender) ?? undefined },
                        chain: chainLabel(chainId),
                      }
                    : undefined,
                canSend: ready && !busy,
                onSend: () => send(covered ? null : () => latest.current.confirm()),
              };

  return (
    <ShopSendOffer
      item={item}
      step={step}
      balance={funds !== "checking" && funds.mana.balance !== null ? <ShopManaAmount wei={funds.mana.balance as ManaWei} chainId={chainId} /> : undefined}
      notice={mine.isError ? <LoadFailure error={mine.error} what="Your existing offers" onRetry={() => void mine.refetch()} /> : null}
      onClose={close}
    />
  );
}
