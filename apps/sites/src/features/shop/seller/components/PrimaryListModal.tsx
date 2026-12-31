// from: shop@94584a5c:app/src/components/PrimaryListModal/PrimaryListModal.tsx, app/src/lib/trades.ts (createPrimaryUsdPeggedListing,
//       ensureMinter), app/src/lib/import.ts (postListingWithRetry)
// A creator puts one of their published items on sale in the Shop: a PRIMARY listing, the one kind a
// credit can pay for. The price is whole credits (one credit is ten US cents), the listing mints up to the
// item's remaining supply, and the first listing from a collection first lets the marketplace mint it (a
// one-time, gasless approval). The creator is paid in MANA.

import type { Exit } from "@shop/checkout/chain/attempts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useLinkClickHandler } from "react-router";

import { Alert, Button, CartItem, GeneralVerified, InputWebCreatorTools, ItemThumb, Modal, cardRarity } from "@dcl/one-ui";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { shortAddress } from "@shop/model/address";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { CENTS_PER_CREDIT, formatUsd, usdCents } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { PayFeeBody, payOffer } from "../../market/components/payFee";
import { retryOf, TryAgainBody } from "../../market/components/tryAgain";
import { useRelaysOnly, useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "../../market/components/kit";
import { createPrimaryUsdPeggedListing, ensureMinter, isMarketplaceMinter, primaryListingUses, usdCentsToUsdWei } from "../../market/lib/trades";
import { confirmItemListed } from "../../market/lib/confirmed-sales";
import { WalletAccountChangedError } from "../../market/lib/tx";
import type { PublishableItem } from "@shop/market/collections";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { postListingWithRetry } from "../lib/import";
import { settleMoving } from "../lib/movingListings";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { t } from "@shop/discovery/intl";
import styles from "./SellerForms.module.css";

const SIX_MONTHS_MS = 1000 * 60 * 60 * 24 * 182;

/** The collection needs its one-time approval, and the confirmation the seller pressed didn't show it: nothing was signed. */
class ApprovalNotShownHereError extends Error {
  override name = "ApprovalNotShownHereError";
}

/** The put-on-sale dialog, the Shop's purchase modal: the price in its body, Cancel and Put on sale in its actions. */
export function PrimaryListModal({ item, chainId = settlementChainId(), onClose, now = Date.now }: { item: PublishableItem; chainId?: ChainId; onClose: () => void; now?: () => number }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  // Everything here is gasless on Polygon (a relayed approval and a signed listing), so an email account's in-app signer
  // puts its own items on sale too.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock("Putting an item on sale", { managed: true });
  const inApp = useSignsInApp();
  const relayOnly = useRelaysOnly();
  const formId = useId();
  const [credits, setCredits] = useState("");
  const write = useWrite(false, { flow: "put_on_sale", chainId });
  const value = Number(credits);
  const valid = /^\d+$/.test(credits.trim()) && Number.isSafeInteger(value) && value >= 1;
  const itemHref = shopPath("itemDetail", { contractAddress: item.contractAddress, itemId: item.blockchainItemId });
  const openItem = useLinkClickHandler<HTMLAnchorElement>(itemHref);
  const available = item.remainingSupply.toLocaleString("en-US");
  const subtitle = `From your collection “${item.collectionName}” · ${available} available`;
  const title = `Publish “${item.name}”`;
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
  const canPublish = valid && !write.busy && enabled !== null;
  const asset = <CartItem art={<ItemThumb image={item.thumbnail || undefined} rarity={cardRarity(item.rarity)} size={137} />} title={item.name} creator={creatorName ? { name: `By ${creatorName}` } : undefined} price={null} />;

  /** `paying`: the wallet whose owner chose to send the collection's approval and pay the fee. The listing is only signed. */
  function publish(paying?: Eip1193Provider, exit?: Exit) {
    const wallet = paying ?? provider;
    if (!wallet) return;
    // What this press showed: "ready" promised no approval, so one found missing now is not asked for on it.
    const shownReady = enabled === true;
    let approvalNotShown = false;
    void (async () => {
      const done = await write.run("Enabling sales for this collection…", "On sale.", async (progress, review) => {
        const approval = await ensureMinter({
          provider: wallet,
          review,
          account: account ?? undefined,
          contractAddress: item.contractAddress,
          chainId,
          paid: !!paying,
          beforeEnable: () => {
            if (shownReady) throw new ApprovalNotShownHereError();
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
        progress(inApp ? "Signing the listing…" : "Sign the listing in your wallet…");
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
        progress("Publishing your item…");
        const created = await postListingWithRetry(trade, { review });
        if (account) confirmItemListed({ account, contractAddress: item.contractAddress, itemId: item.blockchainItemId, priceCredits: value, tradeId: created.id });
        // What an import left unlisted is for sale again.
        if (account) settleMoving(account, (m) => sameAddress(m.contractAddress, item.contractAddress) && m.itemId === item.blockchainItemId);
        await qc.invalidateQueries({ queryKey: ["store-sale-state"] });
        await qc.invalidateQueries({ queryKey: ["collection-sale-state"] });
        return created.id;
      }, exit);
      // Not a failure to show: the dialog changed to the approval it needs.
      if (!done && approvalNotShown) write.reset();
    })();
  }

  // A wallet that changes mid-write keeps the dialog open on the write's progress: closing it would end the write.
  if (block || !provider)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} dismissible={!write.busy} closeButton={!write.busy} closeOnBackdrop={false} onClose={onClose}>
        {block}
        {write.busy ? <WriteStatus state={write.state} /> : null}
      </Modal>
    );
  if (write.state.kind === "done")
    return (
      <Modal
        layout="purchase"
        title="It’s on sale! 🎉"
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
          <b>{item.name}</b> · Listed for {value.toLocaleString("en-US")} credits · {available} available.
        </p>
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
        </PayFeeBody>
      </Modal>
    );
  const exit = write.state.kind === "failed" ? retryOf(write.state.error) : null;
  if (exit)
    return (
      <Modal layout="purchase" title={title} subtitle={subtitle} closeOnBackdrop={false} onClose={onClose}>
        <TryAgainBody testId="shop-primary-warned" check="wait" exit={exit} chainId={chainId} onClose={onClose} onRetry={() => publish(undefined, exit)} onEnds={write.reset}>
          {asset}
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
            {write.busy ? (inApp ? "Publishing…" : "Confirm listing") : enabled === null ? "Checking…" : enabled ? t("myStore.putOnSale") : "Enable & put on sale"}
          </Button>
        ),
      ]}
    >
      <form
        id={formId}
        className={styles.body}
        aria-label={`Put ${item.name} on sale`}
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
        {enabled === false && !write.busy ? (
          <p className={styles.note}>
            {inApp
              ? `First time selling from “${item.collectionName}”? Setting it up takes a moment — after that, listing more items from this collection is instant.`
              : `First time selling from “${item.collectionName}”? It needs a one-time approval, then you’ll confirm the listing — two quick confirmations. After this, listing more items from this collection is a single step.`}
          </p>
        ) : unread && !write.busy ? (
          <Alert tone="error">We couldn’t check whether this collection is ready to sell. Try again.</Alert>
        ) : enabled === true && !write.busy ? (
          <p className={styles.note}>{inApp ? "This collection is ready — publishing is instant." : "This collection is ready — publishing is a single confirmation."}</p>
        ) : null}
        <WriteStatus state={write.state} />
      </form>
    </Modal>
  );
}
