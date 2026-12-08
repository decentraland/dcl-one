// from: shop@2d3bf62:app/src/pages/NamesPage.tsx (en.json names.*), app/src/hooks/useNamesEnabled.ts (replaced: the
// server's credit route is the gate), marketplace@f3956826:webapp/src/components/NamesPage/ClaimNamePage/ClaimNamePage.tsx
// (the banned-names check, the taken-NAME link to the resale browse),
// catalyrst-v2 ui3/src/marketplace/pages/MkNamesPage.tsx and MkClaimNamePage.tsx (superseded)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace sources). Licensed under the Apache License, Version 2.0.
// UNIQUE NAME: the design's names-hero (the visitor's avatar under the nametag the typed NAME fills, the NAME field and
// CLAIM NAME) over "Why buy a NAME?". This page checks the NAME and opens the purchase; the library draws it.
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import { Button, GeneralExternalLink, ShopNamesHero, ShopNamesWhy } from "@dcl/one-ui";
import type { ShopClient } from "@shop/api/shop";
import { creditsCeil } from "@shop/model/money";
import type { PurchaseOffer } from "@shop/model/purchase";
import { presentPayment } from "@shop/payment/present";
import { useLandWallet } from "../land/useLandWallet";
import { quoteNameCredits } from "@shop/names/api";
import { readBannedNames } from "./reads";
import NameBuyModal, { type NameBuyModalProps } from "./NameBuyModal";
import { NAME_CHECK_DEBOUNCE_MS, NAME_INVALID_TEXT, NAME_MAX_LENGTH, NAME_MIN_LENGTH, sanitizeNameInput, validateName } from "./names";
import { useOfferSource } from "../detail/offers";
import { interimNameOffer, NameAlreadyRegisteredError, nameLabel, seamNameOffer, type NameOfferSource } from "./offer";
import { takeNameResume } from "./resume";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import "./names.css";

export type NamesNavState = { resumeName?: string };

type Status =
  | { kind: "idle" }
  | { kind: "invalid"; text: string }
  | { kind: "checking" }
  | { kind: "available"; offer: PurchaseOffer }
  | { kind: "taken" }
  | { kind: "banned" }
  | { kind: "error" };

export type NamesPageProps = {
  client?: ShopClient;
  offerSource?: NameOfferSource;
  loadBanned?: (signal: AbortSignal) => Promise<string[]>;
  debounceMs?: number;
  modal?: Omit<NameBuyModalProps, "name" | "offer" | "onClose">;
  resaleHref?: (name: string) => string;
  /** The visitor's full-body render, drawn under the nametag. */
  avatar?: string;
};

export default function NamesPage({ client, offerSource, loadBanned, debounceMs = NAME_CHECK_DEBOUNCE_MS, modal, resaleHref = (n) => `/shop/names?section=resale&search=${encodeURIComponent(n)}`, avatar }: NamesPageProps) {
  const wallet = useLandWallet();
  const location = useLocation();
  const navigate = useNavigate();
  const marketplace = useMarketplace();
  const navResume = (location.state as NamesNavState | null)?.resumeName;
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [modalOpen, setModalOpen] = useState(false);
  const [pendingResume, setPendingResume] = useState("");
  const [banned, setBanned] = useState<Set<string> | null>(null);
  const [retry, setRetry] = useState(0);
  const seam = useOfferSource();
  const source = useMemo(() => offerSource ?? seamNameOffer(seam) ?? interimNameOffer({ client }), [offerSource, seam, client]);
  const [basePrice, setBasePrice] = useState<number | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    quoteNameCredits(client ?? shopClient(), ctrl.signal).then(
      (q) => {
        if (!ctrl.signal.aborted && "quoted" in q) setBasePrice(creditsCeil(q.quoted));
      },
      () => {},
    );
    return () => ctrl.abort();
  }, [client]);

  useEffect(() => {
    // A link may name the NAME to register (`?name=`, the in-world Shop's CLAIM NAME): taken out of the URL
    // once read, as a navigation's resume is.
    const params = new URLSearchParams(location.search);
    const linked = params.get("name");
    params.delete("name");
    const rest = params.toString();
    // A stashed top-up NAME is taken either way: one the link or the navigation supersedes must not reopen later.
    const stashed = takeNameResume();
    const resume = typeof navResume === "string" && nameLabel(navResume) ? navResume : linked !== null && nameLabel(linked) ? linked : stashed;
    if (navResume || linked !== null) navigate(`${location.pathname}${rest ? `?${rest}` : ""}`, { replace: true, state: null });
    if (!resume) return;
    setValue(resume);
    setPendingResume(resume);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    (loadBanned ? loadBanned(ctrl.signal) : readBannedNames(ctrl.signal)).then(
      (list) => setBanned(new Set(list)),
      () => setBanned(new Set()),
    );
    return () => ctrl.abort();
  }, [loadBanned]);

  useEffect(() => {
    const v = validateName(value);
    if (!v.ok) {
      setStatus(v.reason === "empty" ? { kind: "idle" } : { kind: "invalid", text: NAME_INVALID_TEXT[v.reason] });
      return;
    }
    if (banned?.has(value.toLowerCase())) {
      setStatus({ kind: "banned" });
      return;
    }
    const label = nameLabel(value)!;
    setStatus({ kind: "checking" });
    const ctrl = new AbortController();
    const id = setTimeout(() => {
      source(label, wallet.session, ctrl.signal).then(
        (offer) => {
          if (ctrl.signal.aborted) return;
          setStatus(presentPayment(offer, wallet.session).manaOnly ? { kind: "taken" } : { kind: "available", offer });
        },
        (e: unknown) => {
          if (ctrl.signal.aborted || (e as { name?: string } | null)?.name === "AbortError") return;
          setStatus(e instanceof NameAlreadyRegisteredError ? { kind: "taken" } : { kind: "error" });
        },
      );
    }, debounceMs);
    return () => {
      clearTimeout(id);
      ctrl.abort();
    };
  }, [value, banned, source, wallet.session, debounceMs, retry]);

  const view = status.kind === "available" ? presentPayment(status.offer, wallet.session, { report: () => {} }) : null;
  const creditsOption = view && !view.manaOnly ? view.options.find((o) => o.method === "credits") : undefined;
  const priceCredits = creditsOption?.quote?.method === "credits" ? creditsCeil(creditsOption.quote.quoted) : null;
  const bothMethods = !!creditsOption && !!view?.options.some((o) => o.method === "mana");
  const canClaim = status.kind === "available" && !!view && !view.manaOnly && view.options.length > 0;

  useEffect(() => {
    if (!pendingResume) return;
    if (value.toLowerCase() !== pendingResume.toLowerCase()) {
      setPendingResume("");
      return;
    }
    if (status.kind === "idle" || status.kind === "checking") return;
    if (!canClaim) {
      setPendingResume("");
      return;
    }
    if (wallet.session.kind === "signedOut") return;
    setPendingResume("");
    setModalOpen(true);
  }, [pendingResume, value, status, canClaim, wallet.session.kind]);

  const claim = () => {
    if (!canClaim) return;
    if (wallet.session.kind === "signedOut") {
      wallet.host?.onSignIn?.();
      return;
    }
    setModalOpen(true);
  };

  const takenish = status.kind === "taken" || status.kind === "banned";
  const shownPrice = takenish ? null : (priceCredits ?? basePrice);
  const claimLabel = priceCredits !== null ? `Claim name for ${priceCredits} Credits` : "Claim name";
  const shortIdle = status.kind === "idle" && value.length > 0 && value.length < NAME_MIN_LENGTH;
  const message =
    status.kind === "banned" ? (
      <span>This NAME is not available.</span>
    ) : status.kind === "taken" ? (
      // An offer to the owner is a Marketplace bid (market/access.tsx); without it, only another NAME.
      marketplace ? (
        <>
          <span>This NAME is taken. Choose another NAME or make an offer to the owner.</span>
          <Link className="shop-names__offer" to={resaleHref(value)}>
            Make offer
            <GeneralExternalLink size={16} aria-hidden="true" />
          </Link>
        </>
      ) : (
        <span>This NAME is taken. Choose another NAME.</span>
      )
    ) : status.kind === "checking" ? (
      <span>Checking availability…</span>
    ) : status.kind === "invalid" ? (
      <span>{status.text}</span>
    ) : shortIdle ? (
      <span>Names must be at least {NAME_MIN_LENGTH} characters.</span>
    ) : status.kind === "error" ? (
      <>
        <span>We couldn’t check that NAME right now.</span>
        <Button size="sm" variant="outline" onClick={() => setRetry((r) => r + 1)}>
          Try again
        </Button>
      </>
    ) : undefined;

  return (
    <div className="shop-names__claim" data-testid="names-page">
      <ShopNamesHero
        avatar={avatar}
        value={value}
        onChange={setValue}
        clean={sanitizeNameInput}
        maxLength={NAME_MAX_LENGTH}
        price={shownPrice}
        canClaim={canClaim}
        onClaim={claim}
        claimLabel={claimLabel}
        invalid={takenish}
        message={message}
        announcement={
          status.kind === "available" ? (
            <>
              <span>{value} is available!</span>
              {bothMethods ? <span> Pay with Credits, or with MANA from your wallet.</span> : null}
            </>
          ) : null
        }
      />
      <ShopNamesWhy />
      {modalOpen && status.kind === "available" ? <NameBuyModal {...modal} client={modal?.client ?? client} name={value} offer={status.offer} onClose={() => setModalOpen(false)} /> : null}
    </div>
  );
}
