// from: shop@94584a5c:app/src/components/PrimaryListModal/PrimaryListModal.tsx, app/src/lib/trades.ts (createPrimaryUsdPeggedListing,
//       ensureMinter), app/src/lib/import.ts (postListingWithRetry)
// A creator puts one of their published items on sale in the Shop: a PRIMARY listing, the one kind a
// credit can pay for. The price is whole credits (one credit is ten US cents), the listing mints up to the
// item's remaining supply, and the first listing from a collection first lets the marketplace mint it (a
// one-time, gasless approval). The creator is paid in MANA.

import type { Exit } from "@shop/checkout/chain/attempts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLinkClickHandler } from "react-router";

import { Alert, Button, CartItem, GeneralVerified, InputWebCreatorTools, ItemThumb, Modal, cardRarity, shopCreditsCoinUrl } from "@dcl/one-ui";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { shortAddress } from "@shop/model/address";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { CENTS_PER_CREDIT, formatUsd, usdCents } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { PayFeeBody, payOffer, type PayOffer } from "../../market/components/payFee";
import { retryOf, TryAgainBody } from "../../market/components/tryAgain";
import { useTxWatch } from "../../market/components/useTxWatch";
import { mayStillComplete, nextStepText, useRelaysOnly, useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "../../market/components/kit";
import { createPrimaryUsdPeggedListing, ensureMinter, isMarketplaceMinter, primaryListingUses, usdCentsToUsdWei } from "../../market/lib/trades";
import { confirmItemListed } from "../../market/lib/confirmed-sales";
import { WalletAccountChangedError, type WaitOptions } from "../../market/lib/tx";
import type { PublishableItem } from "@shop/market/collections";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { legacyConflict, listingRefused, postListingWithRetry } from "../lib/import";
import { findItemListing } from "../lib/itemListing";
import { reportItemListed, reportListingFailed } from "../../market/lib/funnelEvents";
import { settleMoving } from "../lib/movingListings";
import { markListingCancelled } from "../../market/lib/dead-listings";
import { liveWhile, type ReviewToken } from "@shop/model/review";
import { cancelItemListing, isDown, lookAtRemoval, removalFailure, unreadyBlock, usePreparedRemoval } from "./itemListingRemoval";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { t } from "@shop/discovery/intl";
import styles from "./SellerForms.module.css";

const SIX_MONTHS_MS = 1000 * 60 * 60 * 24 * 182;

/** The collection needs its one-time approval, and the confirmation the seller pressed didn't show it: nothing was signed. */
class ApprovalNotShownHereError extends Error {
  override name = "ApprovalNotShownHereError";
}

const CONFIRM_REMOVAL = "First, confirm the removal of your current price…";
const CONFIRM_PRICE = "Almost done! Confirm your new price…";
const REMOVING = "Removing your current price…";
const REPRICING = "Publishing your new price…";
/** How long a step runs before the dialog says that it may take a while. */
const SLOW_MS = 20_000;

/** One of the edit's two steps. A step that waits for the wallet isn't slow: it counts from the seller's answer. */
function EditStep({ text, count }: { text: string; count: string }) {
  const [slowText, setSlowText] = useState<string | null>(null);
  const working = text !== CONFIRM_REMOVAL && text !== CONFIRM_PRICE;
  useEffect(() => {
    if (!working) return;
    const timer = setTimeout(() => setSlowText(text), SLOW_MS);
    return () => clearTimeout(timer);
  }, [text, working]);
  return (
    <div role="status" data-testid="edit-price-step">
      <ProcessingBody text={text} count={count}>
        {slowText === text ? <p className={styles.note}>Still working on it. This can take a few minutes — you can keep this open.</p> : null}
      </ProcessingBody>
    </div>
  );
}

/** The old listing's cancellation didn't end well, and nothing was listed: the dialog says how it stands. */
export class OldListingStandsError extends Error {
  override name = "OldListingStandsError";
  constructor(readonly original?: unknown) {
    super();
  }
}

/** How long a listing whose answer was lost may take to show in the Shop's reads. Past it, one that doesn't wasn't published. */
const LISTING_MAY_SHOW_MS = 60_000;

/** How the old listing's cancellation stands. `sent`: it may have gone out, at `at`, so no other goes from here until a read tells whether it did. */
type Stands = { kind: "pays"; offer: PayOffer } | { kind: "warned"; exit: Exit } | { kind: "sent"; text: ReactNode; at: number; txHash?: string } | { kind: "stands"; text: ReactNode };

/**
 * The put-on-sale dialog, the Shop's purchase modal: the price in its body, Cancel and Put on sale in its actions. `edit`: the item's
 * live listing, taken down on the press and published again at the new price; stopped in between, the item is off sale, and
 * the dialog says so and offers to put it back. `onUnsure`: that cancellation may have gone out, with no word of how it ended.
 */
export function PrimaryListModal({ item, chainId = settlementChainId(), edit, onUnsure, onClose, now = Date.now, wait }: { item: PublishableItem; chainId?: ChainId; edit?: { tradeId: string; credits: number }; onUnsure?: () => void; onClose: () => void; now?: () => number; wait?: WaitOptions }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  // Everything here is gasless on Polygon (a relayed approval and a signed listing), so an email account's in-app signer
  // puts its own items on sale too.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock(edit ? "Changing the price" : "Putting an item on sale", { managed: true });
  const inApp = useSignsInApp();
  const relayOnly = useRelaysOnly();
  const formId = useId();
  const [credits, setCredits] = useState(edit ? String(edit.credits) : "");
  const [down, setDown] = useState(false);
  const [stands, setStands] = useState<Stands | null>(null);
  const [again, setAgain] = useState(0);
  // The new listing was handed to the Shop and its answer never came: it may be on sale. `found`: the price a read has it at.
  const [lost, setLost] = useState<{ at: number } | null>(null);
  const [found, setFound] = useState<number | null>(null);
  const seen = useRef<{ tradeId: string; credits: number } | null>(null);
  const prepared = usePreparedRemoval(edit && !down ? { contractAddress: item.contractAddress, itemId: item.blockchainItemId, tradeId: edit.tradeId } : null, account, inApp, again);
  const replaces = !!edit && !down;
  const itemAsset = { category: item.category, name: item.name, image: item.thumbnail };
  const write = useWrite(false, { flow: "put_on_sale", chainId });
  // Left between its two steps, an edit leaves the item off sale.
  useLeaveHold(!!edit && write.busy);
  const value = Number(credits);
  const valid = /^\d+$/.test(credits.trim()) && Number.isSafeInteger(value) && value >= 1;
  const itemHref = shopPath("itemDetail", { contractAddress: item.contractAddress, itemId: item.blockchainItemId });
  const openItem = useLinkClickHandler<HTMLAnchorElement>(itemHref);
  const available = item.remainingSupply.toLocaleString("en-US");
  const subtitle = `From your collection “${item.collectionName}” · ${available} available`;
  const title = edit ? "Edit price" : `Publish “${item.name}”`;
  const { profile } = useCreatorProfile(account);
  const creatorName = profile?.name?.trim() || (account ? shortAddress(account) : "");
  // Whether the collection already lets the Shop mint it: the first listing enables it, once.
  // A read that failed is unknown, not a missing approval, and stays so while it is read again, whatever an earlier read
  // said: nothing is promised, and nothing can be published, until a read answers.
  const minterKey = ["marketplace-minter", chainId, item.contractAddress.toLowerCase()] as const;
  const minter = useQuery({ queryKey: minterKey, queryFn: () => isMarketplaceMinter({ contractAddress: item.contractAddress, chainId }), retry: false });
  const unread = minter.isError;
  const enabled = unread || minter.data === undefined ? null : minter.data === true;
  // The one rule for publishing, for the button and for the form (Enter in the price submits it too).
  const canPublish = valid && !write.busy && enabled !== null && (!replaces || (prepared.kind === "ready" && value !== edit.credits && stands?.kind !== "sent"));
  const asset = <CartItem art={<ItemThumb image={item.thumbnail || undefined} rarity={cardRarity(item.rarity)} size={137} />} title={item.name} creator={creatorName ? { name: `By ${creatorName}` } : undefined} price={null} />;

  const unready = replaces && !write.busy ? unreadyBlock(prepared, <Button onClick={() => setAgain((n) => n + 1)}>Try again</Button>) : null;
  const offSale =
    edit && down && !lost && !write.busy && !(write.state.kind === "failed" && mayStillComplete(write.state.error)) ? (
      <Alert tone="warning" role="alert" data-testid="edit-price-down">
        Your current listing was taken down, but the new price couldn&apos;t be published yet. Try again to put your item back on sale.
        {write.state.kind === "failed" ? [nextStepText(write.state.error, relayOnly)].filter(Boolean).map((next) => ` ${next}`) : null}
      </Alert>
    ) : null;

  /** The old listing is gone: from here on the dialog only publishes. */
  function cameDown(tradeId: string) {
    setDown(true);
    markListingCancelled(qc, tradeId);
  }

  // Nobody stays stuck on a cancellation with no answer: down, the item can go back on sale; still live, it can be tried again.
  const unsure = stands?.kind === "sent" && prepared.kind === "ready" ? { trade: prepared.trade, at: stands.at, txHash: stands.txHash } : null;
  useTxWatch(
    unsure && `${unsure.trade.id}:${unsure.txHash ?? ""}`,
    async () => (unsure && account ? lookAtRemoval(unsure.trade, account, now() - unsure.at, unsure.txHash) : "waiting"),
    (end) => {
      setStands(null);
      if (end === "confirmed" && unsure) return cameDown(unsure.trade.id);
      setStands({ kind: "stands", text: "We couldn't take your current listing down, so the price didn't change. Try again." });
    },
    wait?.pollMs,
  );
  // One listed after its answer was lost ends the edit at the price it has. The Shop refuses a second one of the item meanwhile.
  useTxWatch(
    lost && edit ? `published:${lost.at}` : null,
    async () => {
      const listing = await findItemListing(item, edit!.tradeId);
      seen.current = listing;
      return listing ? "confirmed" : now() - lost!.at >= LISTING_MAY_SHOW_MS ? "dropped" : "waiting";
    },
    () => {
      setLost(null);
      if (!seen.current) return;
      setFound(seen.current.credits);
      if (account) confirmItemListed({ account, contractAddress: item.contractAddress, itemId: item.blockchainItemId, priceCredits: seen.current.credits, tradeId: seen.current.tradeId });
    },
    wait?.pollMs,
  );
  // The page reads its item again until it has the new listing, with this dialog closed too.
  const tellUnsure = useRef(onUnsure);
  tellUnsure.current = onUnsure;
  useEffect(() => {
    if (lost) tellUnsure.current?.();
  }, [lost]);

  /** Takes the old listing down, or keeps how it stands for the dialog and throws. */
  async function takeDown(from: Eip1193Provider, paid: boolean, review: ReviewToken, onAnswered: () => void) {
    if (prepared.kind !== "ready" || !account) throw new OldListingStandsError();
    const { trade } = prepared;
    try {
      await cancelItemListing({ provider: from, account, inApp, trade, review, mode: paid ? "direct" : "gasless-only", wait, onAnswered });
    } catch (error) {
      const failure = removalFailure(error, itemAsset, chainId, inApp);
      const sent = failure.kind === "pending" || failure.kind === "unknown";
      // An earlier try may have landed and made this one fail: the item is off sale then, with nothing left to take down.
      if (!sent && (await isDown(trade, account))) {
        cameDown(trade.id);
        throw new OldListingStandsError(error);
      }
      if (failure.kind === "pays" || failure.kind === "warned") setStands(failure);
      else if (failure.kind === "error") setStands({ kind: "stands", text: failure.message });
      else setStands({ kind: "sent", at: now(), txHash: failure.kind === "pending" ? failure.txHash : undefined, text: "We couldn't confirm that your current listing was taken down, so the new price wasn't published. Check before trying again." });
      if (sent || failure.kind === "warned" || (failure.kind === "error" && failure.untold)) onUnsure?.();
      throw new OldListingStandsError(error);
    }
    cameDown(trade.id);
  }

  /**
   * `paying`: the wallet whose owner chose to pay the fee, of the old listing's cancellation while there is one to replace,
   * and of the collection's approval otherwise. The listing is only signed.
   */
  function publish(paying?: Eip1193Provider, exit?: Exit) {
    if (!provider) return;
    const wallet = replaces ? provider : (paying ?? provider);
    // Signed in anew since the old listing was read: it is read again, and only a later press goes on.
    if (replaces && prepared.kind === "ready" && !prepared.signedIn()) return setAgain((n) => n + 1);
    const signedIn = replaces && prepared.kind === "ready" ? prepared.signedIn : () => true;
    let standing = false;
    setStands(null);
    // What this press showed: "ready" promised no approval, so one found missing now is not asked for on it.
    const shownReady = enabled === true;
    let approvalNotShown = false;
    let sent = false;
    let unanswered = false;
    let failure: unknown = null;
    const listedAt = value;
    void (async () => {
      const done = await write.run(replaces ? (inApp ? REMOVING : CONFIRM_REMOVAL) : edit ? REPRICING : "Enabling sales for this collection…", "On sale.", (progress, attempt) => (async () => {
        const review = replaces ? liveWhile(attempt, signedIn) : attempt;
        if (replaces) {
          await takeDown(paying ?? provider, !!paying, review, () => progress(REMOVING)).catch((e: unknown) => {
            standing = e instanceof OldListingStandsError;
            throw e;
          });
          progress(REPRICING);
        }
        const approval = await ensureMinter({
          provider: wallet,
          review,
          account: account ?? undefined,
          contractAddress: item.contractAddress,
          chainId,
          paid: !replaces && !!paying,
          beforeEnable: () => {
            if (shownReady) throw new ApprovalNotShownHereError();
            if (edit) progress("Enabling sales for this collection…");
          },
        }).catch(async (error: unknown) => {
          if (error instanceof ApprovalNotShownHereError) {
            // The dialog now shows the approval, and asks for it on its own press.
            approvalNotShown = true;
            await qc.cancelQueries({ queryKey: minterKey, exact: true });
            qc.setQueryData(minterKey, false);
          }
          throw error;
        });
        // The collection lets the Shop mint it from here: a retry after a declined signature is one step.
        // A read still in flight started before the approval, so it is dropped rather than left to overwrite this.
        await qc.cancelQueries({ queryKey: minterKey, exact: true });
        qc.setQueryData(minterKey, true);
        progress(edit ? (inApp ? REPRICING : CONFIRM_PRICE) : inApp ? "Signing the listing…" : "Sign the listing in your wallet…");
        const expiresAtMs = now() + SIX_MONTHS_MS;
        // The listing as confirmed here: every remaining unit of this item, at this price, paid to this account.
        const confirmed = confirmIntent({
          kind: "listing",
          account: account ?? "",
          chainId,
          asset: { kind: "item", contract: item.contractAddress, itemId: BigInt(item.blockchainItemId) },
          price: { kind: "usdPegged", wei: BigInt(usdCentsToUsdWei(value * CENTS_PER_CREDIT)) },
          beneficiary: account ?? "",
          uses: primaryListingUses(item.remainingSupply),
          expiresAtMs,
        });
        const trade = await createPrimaryUsdPeggedListing({
          provider: intentProvider(wallet, confirmed, () => review.live()),
          review,
          account: account ?? undefined,
          item: { contractAddress: item.contractAddress, itemId: item.blockchainItemId, chainId },
          usdCents: value * CENTS_PER_CREDIT,
          uses: item.remainingSupply,
          expiresAtMs,
        }).catch((e: unknown) => {
          // The collection's approval went out on this press, so it isn't said that nothing did: the next one asks for the listing alone.
          if (inApp && approval !== null && e instanceof WalletAccountChangedError) throw new Error("Your sign-in changed before the last step was sent. Try again.", { cause: e });
          throw e;
        });
        progress(edit ? REPRICING : "Publishing your item…");
        const created = await postListingWithRetry(trade, { review, onPhase: () => void (sent = true) }).catch((e: unknown) => {
          unanswered = !!edit && sent && !listingRefused(e) && !legacyConflict(e);
          if (unanswered) setLost({ at: now() });
          throw e;
        });
        if (account) confirmItemListed({ account, contractAddress: item.contractAddress, itemId: item.blockchainItemId, priceCredits: value, tradeId: created.id });
        // What an import left unlisted is for sale again.
        if (account) settleMoving(account, (m) => sameAddress(m.contractAddress, item.contractAddress) && m.itemId === item.blockchainItemId);
        await qc.invalidateQueries({ queryKey: ["store-sale-state"] });
        await qc.invalidateQueries({ queryKey: ["collection-sale-state"] });
        return created.id;
      })().catch((e: unknown) => {
        failure = e;
        throw e;
      }), exit);
      // Not a failure to show: the dialog changed to the approval it needs.
      if (done) void reportItemListed({ contract: item.contractAddress, itemId: item.blockchainItemId, priceCredits: listedAt });
      else if (approvalNotShown || standing || unanswered) write.reset();
      else void reportListingFailed(failure);
    })();
  }

  const lostNotice = lost ? (
    <Alert tone="warning" role="alert" data-testid="edit-price-unanswered">
      Your current listing was taken down, but we couldn&apos;t tell whether the new price was published. We&apos;re checking if your item is on sale.
    </Alert>
  ) : null;
  // A wallet that changes mid-write keeps the dialog open on the write's progress: closing it would end the write.
  if (block || !provider)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} dismissible={!write.busy} closeButton={!write.busy} closeOnBackdrop={false} onClose={onClose}>
        {block}
        {lostNotice ?? offSale}
        {write.busy ? <WriteStatus state={write.state} /> : null}
      </Modal>
    );
  if (edit && write.state.kind === "working")
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} dismissible={false} closeButton={false} closeOnBackdrop={false} onClose={onClose}>
        <EditStep text={write.state.label} count={down ? "2/2" : "1/2"} />
      </Modal>
    );
  if (lost)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose} actions={[<Button key="close" size="lg" viewport="responsive" variant="secondary" onClick={onClose}>Close</Button>]}>
        <div className={styles.body}>
          {asset}
          {lostNotice}
        </div>
      </Modal>
    );
  if (write.state.kind === "done" || found !== null)
    return (
      <Modal
        layout="purchase"
        title={edit ? "Your price is updated" : "It’s on sale! 🎉"}
        titleIcon={<GeneralVerified size={32} />}
        onClose={onClose}
        actionsLayout="stack-on-phone"
        actions={[
          <Button
            key="view"
            size="lg"
            viewport="responsive"
            variant="secondary"
            href={itemHref}
            onClick={(e) => {
              openItem(e);
              onClose();
            }}
          >
            View in Shop
          </Button>,
          <Button key="done" size="lg" viewport="responsive" onClick={onClose}>
            Done
          </Button>,
        ]}
      >
        <p className={styles.lead} role="status" data-testid="shop-primary-listed">
          <b>{item.name}</b> · Listed for{" "}
          <span className={styles.price}>
            <img src={shopCreditsCoinUrl} alt="" width={16} height={16} />
            {t("assetCard.credits", { count: found ?? value })}
          </span>{" "}
          · {available} available.
        </p>
      </Modal>
    );
  if (unready)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose} actions={[<Button key="close" size="lg" viewport="responsive" variant="secondary" onClick={onClose}>Close</Button>]}>
        <div className={styles.body} data-testid="edit-price-blocked">
          {asset}
          <Alert tone="error">{unready.text}</Alert>
          {unready.action}
        </div>
      </Modal>
    );
  if (replaces && stands?.kind === "pays")
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose}>
        <PayFeeBody
          testId="edit-price-pays"
          chainId={chainId}
          offer={stands.offer}
          unavailable="The cancellation with no network fee isn't available right now, and nothing was sent."
          disabled={prepared.kind !== "ready"}
          readTimeoutMs={wait?.readTimeoutMs}
          onLater={onClose}
          onFails={(error) => {
            const failure = removalFailure(error, itemAsset, chainId, inApp);
            setStands(failure.kind === "error" ? { kind: "stands", text: failure.message } : null);
          }}
          onEnds={() => setStands(null)}
          send={(from) => publish(from, stands.offer.call.exit)}
          after={<p className={styles.note}>This only takes down your current listing. You sign the new price in the next step.</p>}
        >
          {asset}
        </PayFeeBody>
      </Modal>
    );
  if (replaces && stands?.kind === "warned")
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose}>
        <TryAgainBody testId="edit-price-warned" check="wait" exit={stands.exit} chainId={chainId} onClose={onClose} onRetry={() => publish(undefined, stands.exit)} onEnds={() => setStands(null)}>
          {asset}
        </TryAgainBody>
      </Modal>
    );
  // Only the collection's approval goes through the relay. An account that only relays, such as an email one, never pays a fee.
  const offer = write.state.kind === "failed" && !relayOnly ? payOffer(write.state.error) : null;
  if (offer)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose}>
        <PayFeeBody
          testId="shop-primary-pays"
          chainId={chainId}
          offer={offer}
          unavailable="Enabling sales for this collection with no network fee isn't available right now, and nothing was sent."
          onLater={onClose}
          onFails={write.fail}
          onEnds={write.reset}
          send={(from) => publish(from, offer.call.exit)}
          after={<p className={styles.note}>This only enables sales for “{item.collectionName}”. You sign the listing in the next step.</p>}
        >
          {asset}
          {offSale}
        </PayFeeBody>
      </Modal>
    );
  const exit = write.state.kind === "failed" ? retryOf(write.state.error) : null;
  if (exit)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose}>
        <TryAgainBody testId="shop-primary-warned" check="wait" exit={exit} chainId={chainId} onClose={onClose} onRetry={() => publish(undefined, exit)} onEnds={write.reset}>
          {asset}
          {offSale}
        </TryAgainBody>
      </Modal>
    );
  return (
    <Modal
      layout="purchase"
      title={title}
      subtitle={subtitle}
      dismissible={!write.busy}
      closeButton={!write.busy}
      closeOnBackdrop={false}
      onClose={onClose}
      actionsLayout="stack-on-phone"
      actions={[
        <Button key="cancel" size="lg" viewport="responsive" variant="secondary" disabled={write.busy} onClick={onClose}>
          Cancel
        </Button>,
        unread && !write.busy ? (
          <Button key="main" size="lg" viewport="responsive" disabled={minter.isFetching} onClick={() => void minter.refetch()}>
            Try again
          </Button>
        ) : (
          <Button key="main" size="lg" viewport="responsive" type="submit" form={formId} disabled={!canPublish}>
            {replaces ? (enabled === null || prepared.kind === "reading" ? "Checking…" : "Update price") : write.busy ? (inApp ? "Publishing…" : "Confirm listing") : enabled === null ? "Checking…" : enabled ? t("myStore.putOnSale") : "Enable & put on sale"}
          </Button>
        ),
      ]}
    >
      <form
        id={formId}
        className={styles.body}
        aria-label={edit ? `Edit the price of ${item.name}` : `Put ${item.name} on sale`}
        onSubmit={(e) => {
          e.preventDefault();
          if (canPublish) publish();
        }}
      >
        {asset}
        <InputWebCreatorTools
          label="Price"
          inputMode="numeric"
          value={credits}
          onChange={(e) => setCredits(e.target.value)}
          placeholder="10"
          disabled={write.busy}
          error={credits && !valid ? "Enter a whole number of Credits." : undefined}
          hint={`Priced in whole Credits (1 Credit = $0.10)${valid ? `: ${formatUsd(usdCents(value * CENTS_PER_CREDIT))}` : ""}.`}
        />
        {replaces && !stands && !unread ? <Alert tone="info" role="note">Set a new price for your item. We’ll take down the current listing and publish it again at the new price.</Alert> : null}
        {stands && "text" in stands && !write.busy ? <Alert tone={stands.kind === "sent" ? "warning" : "error"} role="alert">{stands.text}</Alert> : null}
        {offSale}
        {enabled === false && !write.busy ? (
          <p className={styles.note}>
            {inApp
              ? `First time selling from “${item.collectionName}”? Setting it up takes a moment — after that, listing more items from this collection is instant.`
              : `First time selling from “${item.collectionName}”? It needs a one-time approval, then you’ll confirm the listing — two quick confirmations. After this, listing more items from this collection is a single step.`}
          </p>
        ) : unread && !write.busy ? (
          <Alert tone="error">We couldn’t check whether this collection is ready to sell. Try again.</Alert>
        ) : enabled === true && !write.busy && !edit ? (
          <p className={styles.note}>{inApp ? "This collection is ready — publishing is instant." : "This collection is ready — publishing is a single confirmation."}</p>
        ) : null}
        {offSale ? null : <WriteStatus state={write.state} />}
      </form>
    </Modal>
  );
}
