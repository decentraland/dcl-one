// from: shop@94584a5c:app/src/components/SuggestedForYouRow/SuggestedForYouRow.tsx, app/src/hooks/useSuggestedForYou.ts;
// the card's note (its reason's category) from shop@71433483:app/src/components/SuggestedForYouRow/SuggestedForYouRow.tsx
// "Suggested for you": ranked and explained by the server for this visitor (the signed-in account, or
// seeds from the cart and recently viewed). It is asked for only while upstream's rollout flag is on
// (lib/remoteFlags.ts), and it renders only when the server personalised the answer
// and returned enough of it (suggestedHiddenReason); every card carries its reason as its note, and a row with no
// reason to give (trending) is left out.

import { useEffect, useMemo, useRef } from "react";

import { useCart, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import { fetchSuggestedItems, type SuggestedItem } from "@shop/discovery/api";
import { t } from "@shop/discovery/intl";
import { useRecentlyViewed } from "../lib/recently-viewed";
import { REMOTE_FLAG, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { suggestedHiddenReason } from "@shop/discovery/lib/suggestionEvents";
import { explainedRows, reasonCategory } from "../lib/suggestionReasons";
import { buildSuggestionSeeds, seedsKey } from "@shop/discovery/lib/suggestionSeeds";
import { prefetchShopQuery, ShopSuggestedReason, useShopQuery } from "@dcl/one-ui";
import { keyOf } from "@shop/discovery/queryCache";
import AssetCard from "./AssetCard";
import Rail from "./Rail";
import { isResale } from "@shop/market/access-rule";
import { shopReads } from "@/data/lib/shop/reads";

/** The one read size: the item page reads this many and shows fewer, so the cart page reuses its answer. */
export const RAIL_SIZE = 12;
const STALE_MS = 60_000;

type SeedItem = { contractAddress: string; itemId: string | null };

function onIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(run, { timeout: 2_000 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = setTimeout(run, 0);
  return () => clearTimeout(handle);
}

/**
 * `show` keeps the answer's first rows, as a read of that size returns them. `nextCartItem` is what this page's Add
 * to cart puts in the cart: once this read settles, the answer with it in the cart is read on idle, so the rail does
 * not reload behind the cart drawer. While the answer to another cart or other exclusions is read, `result` is the last one
 * the same visitor had, without what is excluded now, however few are left; or nothing, if the rail was hidden for it.
 */
export function useSuggestedForYou(first: number, { exclude, show, nextCartItem }: { exclude?: string[]; show?: number; nextCartItem?: SeedItem | null } = {}) {
  const enabled = useRemoteFlag(REMOTE_FLAG.suggestedForYou);
  const { account } = useShopWallet();
  const cartLines = useCart((s) => s.lines);
  const recentlyViewed = useRecentlyViewed();
  const cart = useMemo(() => cartLines.map((l) => ({ contractAddress: l.asset.contract, itemId: l.asset.token.kind === "item" ? l.asset.token.itemId : null })), [cartLines]);
  const seeds = useMemo(() => buildSuggestionSeeds({ cart, recentlyViewed }), [cart, recentlyViewed]);
  const hasSignal = !!account || seeds.length > 0;
  const excludeKey = (exclude ?? []).join(",");
  const keyFor = (s: string[]) => ["suggested", account ?? "-", seedsKey(s), first, excludeKey];
  const fetchFor = (s: string[]) => (signal: AbortSignal) => fetchSuggestedItems({ address: account ?? undefined, seeds: s, exclude, first }, shopReads(signal));
  const key = enabled && hasSignal ? keyFor(seeds) : null;
  const query = useShopQuery(key, fetchFor(seeds), { staleMs: STALE_MS, keepPrevious: true });
  const answer = query.data;

  const nextSeeds = useMemo(() => (nextCartItem ? buildSuggestionSeeds({ cart: [...cart, nextCartItem], recentlyViewed }) : null), [cart, nextCartItem, recentlyViewed]);
  const settled = !query.isLoading;
  const nextKey = enabled && settled && nextSeeds && seedsKey(nextSeeds) !== seedsKey(seeds) ? keyFor(nextSeeds) : null;
  const nextId = nextKey ? keyOf(nextKey) : null;
  useEffect(() => {
    if (!nextKey || !nextSeeds) return;
    return onIdle(() => prefetchShopQuery(nextKey, fetchFor(nextSeeds), STALE_MS));
    // The key names everything the read depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextId]);

  // A resale is the Marketplace's (market/access.tsx): without it the rail keeps creators' primary sales only. The
  // suggestions route reads no listing type, so the rows are narrowed here.
  const marketplace = useMarketplace("mana");
  const rail = useMemo(() => {
    if (!answer) return undefined;
    // Only the rows the rail can explain: the pages that show their own row in its place count these, too.
    const excluded = new Set(excludeKey.split(","));
    const explained = explainedRows(answer.data).filter((s) => !excluded.has(`${s.contractAddress.toLowerCase()}-${s.itemId}`));
    const rows = show === undefined ? explained : explained.slice(0, show);
    return { ...answer, data: marketplace ? rows : rows.filter((s) => !isResale(s)) };
  }, [answer, excludeKey, marketplace, show]);
  // Whose the last answer was, if the rail showed for it.
  const shownFor = useRef<string | null | undefined>(undefined);
  if (rail && !query.isPlaceholder) {
    const hidden = suggestedHiddenReason({ enabled, hasSignal, isLoading: false, isError: false, personalized: rail.personalized, rowCount: rail.data.length });
    shownFor.current = hidden === null ? account : undefined;
  }
  const result = query.isPlaceholder && shownFor.current !== account ? undefined : rail;
  return { result, isLoading: query.isLoading, isError: !!query.error, enabled, hasSignal };
}

export default function SuggestedForYouRow({ exclude, title, first = RAIL_SIZE, show }: { exclude?: string[]; title?: string; first?: number; show?: number }) {
  const { result, isLoading, isError, enabled, hasSignal } = useSuggestedForYou(first, { exclude, show });
  const items = useMemo(() => result?.data ?? [], [result]);
  const skeletons = isLoading && items.length === 0;

  const hidden = suggestedHiddenReason({ enabled, hasSignal, isLoading, isError, personalized: result?.personalized, rowCount: items.length });
  if (hidden !== null) return null;
  if (!isLoading && items.length === 0) return null;

  return (
    <Rail
      title={title ?? t("overview.suggested.title")}
      items={items}
      loading={skeletons}
      notes
      source="suggested"
      testId={skeletons ? "suggested-row-skeleton" : "suggested-row"}
      renderItem={(item, i) => {
        const s = item as SuggestedItem;
        const category = reasonCategory(s.reason.kind);
        return (
          <div className="shop-suggested">
            <AssetCard item={s} source="suggested" position={i} note={category ? <ShopSuggestedReason category={category} /> : undefined} />
          </div>
        );
      }}
    />
  );
}
