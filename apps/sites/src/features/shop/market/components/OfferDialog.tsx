// from: marketplace@3bf3662f:webapp/src/components/BidPage (BidPage.tsx, BidModal/BidModal.{tsx,css}),
//       webapp/src/modules/bid/sagas.ts (PLACE_BID); catalyrst-v2 ui3/src/marketplace/pages/{MkBidPage,MkBidPage2}.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// An offer on an item or a token, in the design system's Send Offer modal (ShopSendOffer): the price and the expiry the
// buyer sets, then the MANA approval, the signature and the publication, then "Offer sent!". The page that opens it
// owns the item; this owns the offer's reads and its write.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useLinkClickHandler, useLocation } from "react-router";

import { ShopManaAmount, ShopSendOffer, type RarityTagRarity, type ShopSendOfferStep } from "@dcl/one-ui";
import { useProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { EvmAddress } from "@shop/model/address";
import { chainLabel, isPolygon, nativeGasRequired, type ChainId } from "@shop/model/chain";
import type { ManaWei } from "@shop/model/money";
import type { CatalogItem } from "@catalyst-api/market/CatalogItem";
import type { WalletGuidance } from "@shop/model/settlement";
import { RARITIES } from "@shop/discovery/lib/rarity";
import { shopPath } from "@shop/route-pages";
import { fetchBidsByAsset } from "@shop/market/lib/api";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import ManaGuidance from "../../wallet/ManaGuidance";
import { parseManaInput, readManaBalance } from "../lib/mana";
import { DEFAULT_BID_DAYS, placeBid, type BidPhase, type BidTarget } from "../purchase/bids";
import { dateInputMs, dateInputValue, manaNetwork } from "../pages/tokenActionUi";
import { LoadFailure, NetworkNotice, shortAddr, useShopProvider, useWalletBlock, useWrite, WriteStatus } from "./kit";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

const DAY = 86_400_000;

const PHASE_TEXT: Record<BidPhase, string> = {
  approving: "Allowing the marketplace to take the MANA if your bid is accepted…",
  signing: "Sign your bid in your wallet…",
  publishing: "Publishing your bid…",
};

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
  /** What the item or token sells for now in MANA, when it is on sale: the card's price, beside the offer. */
  price?: ManaWei | null;
};

/** An item's MANA price while it is on sale, or none. */
export function itemManaPrice(item: Pick<CatalogItem, "isOnSale" | "price">): ManaWei | null {
  return item.isOnSale && /^\d+$/.test(item.price ?? "") && item.price !== "0" ? (BigInt(item.price) as ManaWei) : null;
}

/** The rarity the card has a colour for, or none. */
function cardRarity(rarity: string | null | undefined): RarityTagRarity | undefined {
  const key = rarity?.toLowerCase();
  return key && RARITIES.includes(key) ? (key as RarityTagRarity) : undefined;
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
  const signs = !!provider && (session.kind === "web3" || (relayed && session.kind === "web2"));
  const block = useWalletBlock("Placing a bid", { managed: relayed });
  const existing = useQuery({
    queryKey: ["bids-by-asset", subject.target.contractAddress, "tokenId" in subject.target ? subject.target.tokenId : subject.target.itemId],
    queryFn: () => fetchBidsByAsset(shopClient(), subject.target),
    enabled: signs && !isOwner,
  });
  const mine = existing.data?.results.filter((b) => !!account && b.bidder.toLowerCase() === account.toLowerCase()) ?? [];
  const balance = useQuery({
    queryKey: ["mana-balance", chainId, account],
    enabled: signs && !!account,
    queryFn: () => readManaBalance(chainId as ChainId, account!),
    staleTime: 30_000,
  });
  const creator = useProfile(subject.creator ?? null);
  const [price, setPrice] = useState("");
  const [expiresAt, setExpiresAt] = useState(() => dateInputValue(now() + DEFAULT_BID_DAYS * DAY));
  const write = useWrite();
  const amount = useMemo(() => parseManaInput(price), [price]);
  const expiresAtMs = dateInputMs(expiresAt);
  const invalidDate = expiresAtMs < now();
  const short = amount !== null && balance.data !== undefined && balance.data < amount;
  const invalidPrice = price !== "" && !amount;
  const myOffersHref = `${shopPath("myItems")}?section=bids`;
  const openMyOffers = useLinkClickHandler<HTMLAnchorElement>(myOffersHref);

  const submit = () => {
    if (!amount || short || invalidDate || write.busy || !provider) return;
    const target = subject.target;
    void write.run("Preparing your bid…", "Bid placed.", async (progress, review) => {
      // The wallet signs this bid and no other: the item, the MANA and the expiry confirmed here.
      const confirmed = confirmIntent({
        kind: "bid",
        account: account ?? "",
        chainId: target.chainId,
        asset: "tokenId" in target ? { kind: "token", contract: target.contractAddress, tokenId: BigInt(target.tokenId) } : { kind: "item", contract: target.contractAddress, itemId: BigInt(target.itemId) },
        priceWei: amount,
        expiresAtMs,
      });
      const bound = intentProvider(provider, confirmed, () => review.live());
      const trade = await placeBid({ provider: bound, review, target, priceWei: amount, expiresAtMs, onPhase: (phase) => progress(PHASE_TEXT[phase]) });
      await qc.invalidateQueries({ queryKey: ["bids-by-asset"] });
      await qc.invalidateQueries({ queryKey: ["bids-by-address"] });
      return trade.id;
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
            : {
                kind: "form",
                network: manaNetwork(chainId),
                price,
                onPrice: (value) => setPrice(value.replace(/[^\d.]/g, "")),
                priceError: short ? "You don't have enough MANA." : invalidPrice ? "Enter a positive MANA amount." : undefined,
                expiresAt,
                minExpiresAt: dateInputValue(now()),
                onExpiresAt: (value) => setExpiresAt(value || dateInputValue(now() + DEFAULT_BID_DAYS * DAY)),
                expiresAtError: invalidDate ? "This date has already passed." : undefined,
                note: relayed ? "Pay with Polygon MANA to have gas fees covered for you by the DAO (item must be at least 1 MANA)." : undefined,
                status: write.state.kind === "idle" ? undefined : <WriteStatus state={write.state} />,
                busy: write.busy,
                canSend: !!amount && !short && !invalidDate && !write.busy,
                onSend: submit,
              };

  const notice =
    step.kind === "form" ? (
      <>
        {!relayed ? <NetworkNotice chainId={chainId} /> : null}
        {existing.isError ? <LoadFailure error={existing.error} what="Your existing bids" onRetry={() => void existing.refetch()} /> : null}
        {mine.length > 0 ? (
          <p role="status">
            You already have {mine.length === 1 ? "a bid" : `${mine.length} bids`} on this item. A new bid does not replace it; cancel the old one from My items if you like.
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
        price: subject.price ? <ShopManaAmount wei={subject.price} chainId={chainId} size={20} /> : undefined,
      }}
      step={step}
      balance={signs && balance.data !== undefined ? <ShopManaAmount wei={balance.data} chainId={chainId} /> : undefined}
      notice={notice}
      onClose={onClose}
    />
  );
}
