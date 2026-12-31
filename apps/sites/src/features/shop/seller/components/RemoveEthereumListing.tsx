// An email account's listing on Ethereum taken down from its own address, sent by the purchase store (market/ethereum): the
// marketplace's cancellation of the trade it signed (the action `unlist`), or of the order an older listing is (`removeOrder`).
// The listing is read and matched to the account's list before the button can be pressed; what the store sends is that one's
// removal, whatever a later read says. It is done once the chain says nobody can buy it any more.
import { Alert, GeneralVerified, ShopManaLine } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { myItemsRouteFor } from "@shop/discovery/lib/routes";
import { isMyLand } from "@shop/land/my-land";
import type { EthereumAction } from "@shop/market/lib/ethereumActions";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { parseManaWei } from "@shop/model/money";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, ProcessingBody } from "../../checkout/components/CheckoutDialog";
import { landChainId } from "@/data/lib/shop/land-chain";
import { listingLabel, USD_PRICE_TEXT, usdPrice } from "../../market/components/AssetTile";
import { formatDate, ManaAmount, manaNetworkOf } from "../../market/components/kit";
import { useIsOwner, type TokenRecord } from "../../market/components/TokenAction";
import { BlockedBody, DialogHint, TokenAsset, TokenDoneBody, tokenKind, tokenName, TokenNameText, useKeptScreen, useSignInBlock, type Block, type TokenDialogSlot } from "../../market/components/tokenDialog";
import { useEthereumAction } from "../../market/components/useEthereumAction";
import { listingRemoval, orderRemoval } from "../../market/ethereum/actions";
import { useEthereumByEmail } from "../../market/ethereum/capability";
import { useEthereumAfterSignIn } from "../../market/signerAway";
import { persistedEthereumSend } from "../../market/ethereum/persisted";
import { unresolved } from "../../market/ethereum/records";
import type { EthereumPurchaseEnv } from "../../market/ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../../market/ethereum/venue";
import { liveTradeId, markListingCancelled } from "../../market/lib/dead-listings";
import { listingOf, liveOrders, orderKey, orderRef, sameListing, sameOrder, type SellerOrder } from "../../market/purchase/ownListing";
import { preparedPrice } from "../lib/emailResale";
import { patchManageCaches } from "../lib/manage-cache";
import { usePreparedListing } from "../lib/usePreparedListing";
import { ActiveListings, useSellerListings } from "./ActiveListings";

/**
 * Whether the signed-in email account takes `token`'s listing down from its own address: any token on Ethereum, a NAME too.
 * It can't list a NAME for sale (`useSendsOnEthereum`), but it may hold one that is on sale, and taking that down moves nothing.
 */
export function useRemovesOnEthereum(token: { chainId: number }): boolean {
  const byEmail = useEthereumByEmail();
  return byEmail && token.chainId === landChainId();
}

/** The same once it signs in again, for an account whose signer is gone (`market/signerAway.ts`). */
export function useRemovesAfterSignIn(token: { chainId: number }): boolean {
  const byEmail = useEthereumAfterSignIn();
  return byEmail && token.chainId === landChainId();
}

/** The id `order` is prepared under. */
const preparedId = (order: SellerOrder): string => order.tradeId || order.id.toLowerCase();

/** `price`: as the trade was signed, which says whether it is in MANA or in dollars. */
type Removal = { purchase: EthereumPurchase; order: SellerOrder; price: NonNullable<ReturnType<typeof preparedPrice>> };

export function RemoveEthereumListing({ token, keep, onClose, env }: { token: TokenRecord; keep: TokenDialogSlot["keep"]; onClose: () => void; env?: EthereumPurchaseEnv }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const owner = useIsOwner(token);
  const capable = useRemovesOnEthereum(token);
  const signsIn = useRemovesAfterSignIn(token);
  const signIn = useSignInBlock();
  const name = tokenName(token);
  const named = <TokenNameText token={token} />;
  const book = useSellerListings(token);
  const orders = liveOrders(book.data ?? [], (id) => !liveTradeId(qc, id));
  const [choice, setChoice] = useState<SellerOrder>();
  const multiple = orders.length > 1;
  const selected = choice ?? (orders.length === 1 ? orders[0] : undefined);
  const gone = !!choice && book.isSuccess && !orders.some((row) => sameOrder(row, choice));
  const { prepared, again } = usePreparedListing(owner && capable && book.isSuccess && !gone ? (selected ?? null) : null, token, account);
  // The one read for the listing chosen now: a choice just changed has none yet.
  const listing = prepared.kind === "ready" && selected && prepared.listing.id === preparedId(selected) ? prepared.listing : null;
  const unheld = prepared.kind === "changed";
  const reviewed = useMemo<Removal | null>(() => {
    if (!selected || !account) return null;
    const removalBy = (action: EthereumAction, price: Removal["price"]): Removal => ({ purchase: { kind: "action", chainId: token.chainId, action, item: { name: tokenName(token), kind: tokenKind(token), image: token.image } }, order: selected, price });
    if (listing) {
      const action = listing.trade ? listingRemoval(listing.trade, token, account) : orderRemoval({ marketplace: listing.reviewed.venue, order: listing.id }, token, account);
      const price = preparedPrice(listing);
      return action && price ? removalBy(action, price) : null;
    }
    // The marketplace holds an older listing no more, and the Shop still lists it. The removal this browser sent of it is
    // followed to how it ended; nothing is sent again.
    const wei = unheld && !selected.tradeId ? parseManaWei(selected.price) : null;
    if (wei === null) return null;
    const sent = removalBy(orderRemoval({ marketplace: selected.marketplaceAddress, order: selected.id }, token, account), { kind: "mana", wei });
    return persistedEthereumSend(account, sent.purchase, token.chainId as EthereumChainId, env?.records)?.some((r) => unresolved(r) || r.outcome === "success") ? sent : null;
    // The same removal while the prepared listing is: its list or its token read again reuses it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing, unheld, selected && orderKey(selected), account, token.chainId, token.contractAddress, token.tokenId]);
  // It stays on the removal it started: the account's list stops showing it meanwhile.
  const { action: removal, view, done, under, close, screen, fee, ready } = useEthereumAction({ reviewed, account, purpose: "unlist", done: "unlisted", feeTestId: "shop-remove-fee", onClose, env });
  useKeptScreen(keep, under);
  const another = done && !!view.done?.another;
  const removedId = done && removal ? orderRef(removal.order).id : null;
  const only = orders.every((row) => orderRef(row).id === removedId);
  useEffect(() => {
    if (!removedId) return;
    if (!another) markListingCancelled(qc, removedId);
    if (only && !another) patchManageCaches(qc, { address: account ?? undefined, contractAddress: token.contractAddress, chainId: token.chainId, tokenId: token.tokenId, category: token.category }, { kind: "removed" });
    for (const queryKey of [["token", token.contractAddress, token.tokenId], ["my-assets", account], ["owned-token", token.contractAddress, token.tokenId], ["secondary-sale-state"]]) void qc.invalidateQueries({ queryKey });
    void qc.invalidateQueries({ predicate: isMyLand });
    // Once, as it ends: `only` is what the list said then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [removedId]);

  if (another)
    return (
      <DialogShell title="Remove listing" subject={name} testId="shop-remove" busy={false} onClose={onClose} phase="review" status="">
        <BlockedBody asset={<TokenAsset token={token} price={null} />} block={{ text: <>Another listing of {named} was removed instead of this one. Check My items to see if it&apos;s still for sale.</> }} onClose={onClose} testId="shop-remove-another" />
      </DialogShell>
    );
  if (done)
    return (
      <DialogShell title="Listing removed!" titleIcon={<GeneralVerified size={32} />} subject={name} testId="shop-remove" busy={false} onClose={onClose} phase="done" status={`Listing removed for ${name}.`}>
        <TokenDoneBody testId="shop-remove-done" text={<>Nobody can buy {named} from that listing anymore. It can still show in the Shop for a few minutes.</>}>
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
  if (screen) return screen;

  // The marketplace holds it no more, and the read of how its removal ended got no answer.
  const untold = unheld && !!removal && !view.review && !view.busy && view.funds !== "checking";
  const changed: Block = { text: <>We couldn&apos;t match the listing of {named} to the one shown here, so nothing was sent. Open it again to see how it is now.</> };
  const block: Block | null = !capable && !signsIn
    ? { text: <>Removing listings from this account isn&apos;t available right now.</> }
    : !owner
      ? { text: <>You don&apos;t own {named}, so you can&apos;t remove its listing.</> }
      : !capable
        ? signIn
        : gone || (unheld && (!removal || view.review)) || (listing && !reviewed)
        ? changed
        : book.isError || prepared.kind === "unread" || untold
          ? { text: "We couldn't verify your active listings.", action: <DialogButton variant="primary" onClick={() => (book.isError ? void book.refetch() : untold ? void view.refresh() : again())}>Try again</DialogButton> }
          : book.isSuccess && orders.length === 0
            ? { text: <>{named} isn&apos;t for sale.</> }
            : null;
  const choices = multiple ? <ActiveListings orders={orders} selected={choice && orderKey(choice)} onSelect={(id) => setChoice(orders.find((row) => orderKey(row) === id))} /> : null;
  // The price of the listing being removed. The token's own may be another one's, until the Shop catches up.
  const removing = !removal ? null : removal.price.kind === "mana" ? <ManaAmount wei={removal.price.wei} network={manaNetworkOf(token.chainId)} /> : usdPrice(removal.price.usdWei);
  const unmatched = book.isError || gone || unheld || prepared.kind === "unread" || (!!listing && !reviewed);
  // The token's own price doesn't say its currency: it shows only for an on-chain listing, always in MANA.
  const shown = listingOf(token, () => false);
  const tokens = shown?.kind === "order" && (!selected || sameListing(orderRef(selected), shown)) ? listingLabel(token) : null;
  const asset = <TokenAsset token={token} price={multiple ? removing : (removing ?? tokens ?? (unmatched ? "Price unavailable" : null))} />;
  const shell = { title: "Remove listing", subject: name, testId: "shop-remove", onClose: close, phase: "review", status: "" };
  if (block)
    return (
      <DialogShell {...shell} busy={false}>
        <BlockedBody asset={<>{asset}{capable && owner ? choices : null}</>} block={block} onClose={onClose} testId="shop-remove-blocked" />
      </DialogShell>
    );
  if (book.isPending || unheld || (!multiple && !removal))
    return (
      <DialogShell {...shell} busy={false}>
        <ProcessingBody text="Checking active listings…" />
      </DialogShell>
    );
  // The listing is confirmed only under the sign-in it was read with: signed in anew since, it is read again.
  const confirm = () => {
    if (prepared.kind !== "ready" || !removal || !selected || !sameOrder(removal.order, selected)) return;
    if (!prepared.signedIn()) return again();
    void view.confirm();
  };
  return (
    <DialogShell {...shell} busy={view.busy}>
      <DialogBody testId="shop-remove-confirm">
        {asset}
        {choices}
        {removal?.price.kind === "usdPegged" ? <DialogHint testId="shop-remove-in-usd"><ShopManaLine network={manaNetworkOf(token.chainId)}>{USD_PRICE_TEXT}</ShopManaLine></DialogHint> : null}
        {multiple ? <Alert tone="info" role="note">Only the selected listing will be removed. Other listings will stay active.</Alert> : <DialogNote>Remove this listing for {named}?</DialogNote>}
        {fee}
        {removal?.order.expiresAt ? <DialogHint testId="shop-remove-expires">If you do nothing, the listing ends by itself on {formatDate(removal.order.expiresAt)}, at no cost.</DialogHint> : null}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={onClose} disabled={view.busy}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" onClick={confirm} disabled={!ready}>
            Remove listing
          </DialogButton>
        </DialogCtas>
        {view.review ? <DialogHint>Confirming here sends it from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
