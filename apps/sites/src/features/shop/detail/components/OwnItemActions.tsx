// from: shop@2d3bf62:app/src/pages/ItemDetail.tsx (the `manage` actions of a creator's own primary item)
// What a creator does with their own item on its page, in place of buying it: puts it up for sale, takes it off, issues
// copies. A sale in MANA or at an old store price isn't managed here: the Manage link opens the collection, as My Store's.

import { useEffect, useRef, useState } from "react";

import { Button, GeneralEdit, GeneralExternalLink } from "@dcl/one-ui";
import { pdpText } from "@shop/detail/lib/copy";
import { t } from "@shop/discovery/intl";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { LoadFailure } from "../../market/components/kit";
import type { DialogAsset } from "../../market/components/tokenDialog";
import { CONFIRMED_FOR_MS, FIRST_READ_MS, forgetItemsListed, type ItemListed, LAST_READ_MS } from "../../market/lib/confirmed-sales";
import { IssueModal } from "../../seller/components/IssueModal";
import { PrimaryListModal } from "../../seller/components/PrimaryListModal";
import { RemoveItemListing } from "../../seller/components/RemoveItemListing";
import { listingOver, useCreations } from "../../seller/hooks";

/** `managed`: a sale for Credits, by its listing and the price that one has, before any discount. `elsewhere`: in MANA, or an old store price. */
export type OwnSale = { kind: "none" } | { kind: "managed"; tradeId: string; credits: number } | { kind: "elsewhere" };

type Props = {
  account: string;
  contractAddress: string;
  itemId: string;
  chainId: ChainId;
  asset: DialogAsset;
  sale: OwnSale;
  /** The copies left, as the page shows them. */
  stock: number | null;
  /** The sale made here that the page's reads don't have yet. */
  listed: ItemListed | undefined;
  /** The page's reads still have on sale what was taken down here. */
  behind: boolean;
  /** Reads the listing and the stock again, with what is shown still on screen. */
  onRead: () => Promise<unknown>;
  /** Told while a dialog is open: the page keeps these on screen until it closes. */
  onManaging: (open: boolean) => void;
};

/** Runs `read` while `waiting`, more and more apart, for as long as what was done here is waited for. */
function useReadUntil(waiting: string | null, read: () => Promise<unknown>): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (waiting === null) return;
    const since = Date.now();
    let wait = FIRST_READ_MS;
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const later = () => {
      timer = setTimeout(async () => {
        await latest.current();
        if (!live || Date.now() - since >= CONFIRMED_FOR_MS) return;
        wait = Math.min(wait * 2, LAST_READ_MS);
        later();
      }, wait);
    };
    later();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [waiting]);
}

export default function OwnItemActions({ account, contractAddress, itemId, chainId, asset, sale, stock, listed, behind, onRead, onManaging }: Props) {
  const creations = useCreations(account);
  const [dialog, setDialog] = useState<{ kind: "list" | "issue" } | { kind: "remove"; tradeId: string } | { kind: "edit"; tradeId: string; credits: number } | null>(null);
  const open = dialog !== null;
  useEffect(() => {
    if (!open) return;
    onManaging(true);
    return () => onManaging(false);
  }, [open, onManaging]);
  // What the page showed as copies were issued, or as a removal ended with no answer: it is read again until it changes.
  const shown = `${sale.kind === "managed" ? sale.tradeId : sale.kind}|${stock}`;
  const [from, setFrom] = useState<string | null>(null);
  const waiting = [listed?.tradeId, behind && "gone", from === shown && from].filter(Boolean).join();
  useReadUntil(waiting || null, async () => {
    if (listed && (Date.now() - listed.at >= CONFIRMED_FOR_MS || (await listingOver(listed)))) forgetItemsListed([listed]);
    await onRead();
  });

  const record = creations.data?.find((i) => sameAddress(i.contractAddress, contractAddress) && i.blockchainItemId === itemId);
  const mintable = record && record.remainingSupply > 0 ? record : null;
  const close = () => setDialog(null);
  return (
    <section className="shop-detail__manage" data-testid="own-item-actions" aria-label="Manage your item">
      {sale.kind === "none" ? (
        <Button variant="dark" size="lg" className="shop-detail__manage-action" disabled={!mintable} onClick={() => setDialog({ kind: "list" })} data-testid="own-item-list">
          Put up for sale
        </Button>
      ) : sale.kind === "managed" ? (
        <>
          <Button variant="secondary" size="lg" className="shop-detail__manage-action" startIcon={<GeneralEdit size={24} aria-hidden="true" />} disabled={!mintable} onClick={() => setDialog({ kind: "edit", tradeId: sale.tradeId, credits: sale.credits })} data-testid="own-item-edit">
            {pdpText("itemDetail.editPrice")}
          </Button>
          <Button variant="dark" size="lg" className="shop-detail__manage-action" onClick={() => setDialog({ kind: "remove", tradeId: sale.tradeId })} data-testid="own-item-remove">
            {t("itemDetail.manageCancel")}
          </Button>
        </>
      ) : (
        <Button
          variant="dark"
          size="lg"
          className="shop-detail__manage-action"
          href={`/create/collections${record?.collectionId ? `/${record.collectionId}` : ""}`}
          target="_blank"
          rel="noopener noreferrer"
          endIcon={<GeneralExternalLink size={20} aria-hidden />}
          data-testid="own-item-manage"
        >
          {t("myStore.manage")}
        </Button>
      )}
      {mintable ? (
        <Button variant="text" size="lg" className="shop-detail__manage-action" onClick={() => setDialog({ kind: "issue" })} data-testid="own-item-issue">
          {t("myStore.issueCopies")}
        </Button>
      ) : null}
      {creations.isError ? <LoadFailure error={creations.error} what="Your item" onRetry={() => void creations.refetch()} /> : null}
      {dialog?.kind === "list" && record ? <PrimaryListModal item={record} onClose={close} /> : null}
      {dialog?.kind === "edit" && record ? <PrimaryListModal item={record} edit={dialog} onUnsure={() => setFrom(shown)} onClose={close} /> : null}
      {dialog?.kind === "issue" && record ? <IssueModal item={record} onIssued={() => setFrom(shown)} onClose={close} /> : null}
      {dialog?.kind === "remove" ? <RemoveItemListing item={{ contractAddress, itemId, tradeId: dialog.tradeId }} asset={asset} chainId={chainId} onUnsure={() => setFrom(shown)} onClose={close} /> : null}
    </section>
  );
}
