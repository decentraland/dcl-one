// My items › LAND: the LAND the account owns, as the LAND page's cards, and the LAND it rents, with what it can do there.
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useHref, useLinkClickHandler } from "react-router";

import { ChromeLink, ShopInventorySkeleton, ShopLandTabs, ShopNoOwnedLand, ShopOwnedLands, ShopRentedLands, type ShopLandTab, type ShopRentedLand, type ShopRentedLandStep } from "@dcl/one-ui";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { txHref } from "@dcl/one-ui/apps/shop/land/evm";
import { fetchOwnedLandPage } from "@shop/land/api";
import { myLandKey } from "@shop/land/my-land";
import { fetchRentedLand, type RentedLand } from "@shop/land/rented";
import { shopPath } from "@shop/route-pages";
import { nodeMapImage } from "@web-core/thumbnail";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { manaText, shortDateText } from "../../../land/format";
import LandCard from "../../../land/LandCard";
import { CREATOR_HUB_HREF, SDK_DOCS_HREF } from "../../../land/links";
import { formatDate, LoadFailure, useNextPage } from "../../components/kit";

const PAGE_SIZE = 48;

/** What a tenant can do with its LAND: the rent page's own list. */
const STEPS: readonly ShopRentedLandStep[] = [
  { title: "Get creative with the Creator Hub", detail: "Easily create simpler scenes.", href: CREATOR_HUB_HREF },
  { title: "Build more complex scenes with our SDK", detail: "Ideal if you have some technical background.", href: SDK_DOCS_HREF, external: true },
  { title: "Manage LAND", detail: "Add an existing scene, or review permissions.", href: CREATOR_HUB_HREF },
];

function useLandLink(search: string) {
  const to = `${shopPath("lands")}${search}`;
  return { href: useHref(to), onClick: useLinkClickHandler<HTMLAnchorElement>(to) };
}

function OwnedLand({ address }: { address: string }) {
  const browse = useLandLink("");
  const queryKey = myLandKey(address, "owned");
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: 0,
    // It takes no `signal`: a query that does drops the next page asked for offline when another tab is opened.
    queryFn: ({ pageParam }) => fetchOwnedLandPage(address, { first: PAGE_SIZE, skip: pageParam }, { client: shopClient() }),
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, page) => n + page.results.length, 0);
      return loaded < last.total && last.results.length > 0 ? loaded : undefined;
    },
  });
  const next = useNextPage(queryKey, query);
  if (query.isPending) return <ShopInventorySkeleton label="Loading your LAND…" />;
  if (!query.data) return <LoadFailure error={query.error} what="Your LAND" onRetry={() => void query.refetch()} />;
  const land = query.data.pages.flatMap((page) => page.results);
  if (land.length === 0) return <ShopNoOwnedLand browse={browse} />;
  return (
    <ShopOwnedLands
      hasMore={query.hasNextPage}
      loadingMore={next.loading}
      onLoadMore={next.load}
      failure={next.failed ? <LoadFailure error={query.error} what="More of your LAND" onRetry={next.load} /> : null}
    >
      {land.map((result, position) => (
        <LandCard key={result.nft.id} result={result} position={position} owned />
      ))}
    </ShopOwnedLands>
  );
}

const card = (land: RentedLand, tenant: string): ShopRentedLand => ({
  id: land.id,
  name: land.name,
  href: shopPath("tokenDetail", { contractAddress: land.contractAddress.toLowerCase(), tokenId: land.tokenId }),
  image: nodeMapImage(land.image),
  end: formatDate(land.endsAt),
  endShort: shortDateText(land.endsAt),
  days: land.days,
  mana: land.manaWei === null ? undefined : manaText(land.manaWei),
  transactionHref: land.txHash ? txHref(land.chainId, land.txHash) : undefined,
  operatedByOther: land.operator !== null && land.operator !== tenant.toLowerCase(),
});

function Rented({ address }: { address: string }) {
  const browse = useLandLink("?onlyOnRent=true");
  const query = useQuery({
    queryKey: myLandKey(address, "rented"),
    queryFn: ({ signal }) => fetchRentedLand(address, { client: shopClient(), signal, sleep: defaultSleep }),
  });
  const cards = useMemo(() => {
    const shown = (rows: RentedLand[]) => rows.map((land) => card(land, address));
    return query.data && { active: shown(query.data.active), ended: shown(query.data.ended) };
  }, [query.data, address]);
  if (query.isError && !cards) return <LoadFailure error={query.error} what="The LAND you rented" onRetry={() => void query.refetch()} />;
  if (!cards) return <ShopInventorySkeleton label="Loading the LAND you rented…" />;
  return <ShopRentedLands active={cards.active} ended={cards.ended} steps={STEPS} browse={browse} linkComponent={ChromeLink} />;
}

export function LandSection({ address, tab, onTab, onOpenFilters }: { address: string; tab: ShopLandTab; onTab: (tab: ShopLandTab) => void; onOpenFilters: () => void }) {
  return (
    <ShopLandTabs tab={tab} onTab={onTab} onOpenFilters={onOpenFilters}>
      {tab === "rented" ? <Rented address={address} /> : <OwnedLand address={address} />}
    </ShopLandTabs>
  );
}
