// from: shop@94584a5c:app/src/components/PrimaryListModal/PrimaryListModal.tsx, app/src/lib/trades.ts (createPrimaryUsdPeggedListing,
//       ensureMinter), app/src/lib/import.ts (postListingWithRetry)
// A creator puts one of their published items on sale in the Shop: a PRIMARY listing, the one kind a
// credit can pay for. The price is whole credits (one credit is ten US cents), the listing mints up to the
// item's remaining supply, and the first listing from a collection first lets the marketplace mint it (a
// one-time, gasless approval). The creator is paid in MANA.

import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useLinkClickHandler } from "react-router";

import { Button, GeneralVerified, InputWebCreatorTools, Modal } from "@dcl/one-ui";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { CENTS_PER_CREDIT, formatUsd, usdCents } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "../../market/components/kit";
import { createPrimaryUsdPeggedListing, ensureMinter, primaryListingUses, usdCentsToUsdWei } from "../../market/lib/trades";
import type { PublishableItem } from "@shop/market/collections";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { postListingWithRetry } from "../lib/import";
import { settleMoving } from "../lib/movingListings";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { t } from "@shop/discovery/intl";
import styles from "./SellerForms.module.css";

const SIX_MONTHS_MS = 1000 * 60 * 60 * 24 * 182;

/** The put-on-sale dialog, the Shop's purchase modal: the price in its body, Cancel and Put on sale in its actions. */
export function PrimaryListModal({ item, chainId = settlementChainId(), onClose, now = Date.now }: { item: PublishableItem; chainId?: ChainId; onClose: () => void; now?: () => number }) {
  const qc = useQueryClient();
  const { account } = useShopWallet();
  // Everything here is gasless on Polygon (a relayed approval and a signed listing), so an email account's in-app signer
  // puts its own items on sale too.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock("Putting an item on sale", { managed: true });
  const inApp = useSignsInApp();
  const formId = useId();
  const [credits, setCredits] = useState("");
  const write = useWrite(false, { flow: "put_on_sale", chainId });
  const value = Number(credits);
  const valid = /^\d+$/.test(credits.trim()) && Number.isSafeInteger(value) && value >= 1;
  const itemHref = shopPath("itemDetail", { contractAddress: item.contractAddress, itemId: item.blockchainItemId });
  const openItem = useLinkClickHandler<HTMLAnchorElement>(itemHref);
  const subtitle = `From “${item.collectionName}” · ${item.remainingSupply.toLocaleString("en-US")} available`;

  // A wallet that changes mid-write keeps the dialog open on the write's progress: closing it would end the write.
  if (block || !provider)
    return (
      <Modal layout="purchase" title={`Put “${item.name}” on sale`} subtitle={subtitle} dismissible={!write.busy} closeButton={!write.busy} closeOnBackdrop={false} onClose={onClose}>
        {block}
        {write.busy ? <WriteStatus state={write.state} /> : null}
      </Modal>
    );
  if (write.state.kind === "done")
    return (
      <Modal
        layout="purchase"
        title="On sale"
        titleIcon={<GeneralVerified size={32} />}
        onClose={onClose}
        actions={
          <>
            <Button
              size="lg"
              viewport="responsive"
              variant="secondary"
              href={itemHref}
              onClick={(e) => {
                openItem(e);
                onClose();
              }}
            >
              View item
            </Button>
            <Button size="lg" viewport="responsive" onClick={onClose}>
              Close
            </Button>
          </>
        }
      >
        <p className={styles.lead} role="status" data-testid="shop-primary-listed">
          “{item.name}” is on sale for {value.toLocaleString("en-US")} credits · {item.remainingSupply.toLocaleString("en-US")} available.
        </p>
      </Modal>
    );
  return (
    <Modal
      layout="purchase"
      title={`Put “${item.name}” on sale`}
      subtitle={subtitle}
      dismissible={!write.busy}
      closeButton={!write.busy}
      closeOnBackdrop={false}
      onClose={onClose}
      actions={
        <>
          <Button size="lg" viewport="responsive" variant="secondary" disabled={write.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button size="lg" viewport="responsive" type="submit" form={formId} disabled={!valid || write.busy}>
            {write.busy ? "Publishing…" : t("myStore.putOnSale")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.body}
        aria-label={`Put ${item.name} on sale`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || write.busy) return;
          void write.run("Enabling sales for this collection…", "On sale.", async (progress, review) => {
            await ensureMinter({ provider, review, contractAddress: item.contractAddress, chainId });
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
              provider: intentProvider(provider, confirmed, () => review.live()),
              review,
              item: { contractAddress: item.contractAddress, itemId: item.blockchainItemId, chainId },
              usdCents: value * CENTS_PER_CREDIT,
              uses: item.remainingSupply,
              expiresAtMs,
            });
            progress("Publishing your item…");
            const created = await postListingWithRetry(trade, { review });
            // What an import left unlisted is for sale again.
            if (account) settleMoving(account, (m) => sameAddress(m.contractAddress, item.contractAddress) && m.itemId === item.blockchainItemId);
            await qc.invalidateQueries({ queryKey: ["store-sale-state"] });
            await qc.invalidateQueries({ queryKey: ["collection-sale-state"] });
            return created.id;
          });
        }}
      >
        <InputWebCreatorTools
          label="Price (Credits)"
          inputMode="numeric"
          value={credits}
          onChange={(e) => setCredits(e.target.value)}
          placeholder="10"
          disabled={write.busy}
          error={credits && !valid ? "Enter a whole number of Credits." : undefined}
          hint={`Priced in whole Credits (1 Credit = $0.10)${valid ? `: ${formatUsd(usdCents(value * CENTS_PER_CREDIT))}` : ""}. Buyers pay with Credits or MANA; you are paid in MANA.`}
        />
        <p className={styles.note}>The first listing from a collection asks you to let the Shop mint it (once, no gas); then you confirm the listing.</p>
        <WriteStatus state={write.state} />
      </form>
    </Modal>
  );
}
