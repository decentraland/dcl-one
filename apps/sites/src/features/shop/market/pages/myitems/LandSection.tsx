// My items › LAND: the LAND the account owns, as the LAND page's cards, and the LAND it rents, with what it can do there.
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useHref, useLinkClickHandler, useSearchParams } from "react-router";

import { ChromeLink, ShopInventorySkeleton, ShopLandTabs, ShopNoOwnedLand, ShopOwnedLands, ShopRentedLands, type ShopLandTab, type ShopRentedLand, type ShopRentedLandStep } from "@dcl/one-ui";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { txHref } from "@dcl/one-ui/apps/shop/land/evm";
import { itemsPageIndex } from "@shop/discovery/lib/itemsGrid";
import { fetchOwnedLandPage } from "@shop/land/api";
import { landCategoryOf } from "@shop/land/contracts";
import { myLandKey } from "@shop/land/my-land";
import { fetchRentedLand, type RentedLand } from "@shop/land/rented";
import { isEthereum, type ChainId } from "@shop/model/chain";
import { shopPath } from "@shop/route-pages";
import { nodeMapImage } from "@web-core/thumbnail";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { manaText, shortDateText } from "../../../land/format";
import LandCard from "../../../land/LandCard";
import { CREATOR_HUB_HREF, SDK_DOCS_HREF } from "../../../land/links";
import { JUST_BOUGHT } from "../../components/AssetTile";
import { BoughtNotice } from "../../components/BoughtNotice";
import { formatDate, LoadFailure } from "../../components/kit";
import { usePagedList } from "../../components/usePagedList";
import { tokenKey } from "../../store/cancelledOffers";
import { useRentalsArriving, withBought, type Bought, type Left } from "../../lib/arrivals";
import gridPager from "../../../discovery/components/GridPager.module.css";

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

function OwnedLand({ address, bought, left, onAgain }: { address: string; bought: readonly Bought[]; left: Left; onAgain: () => void }) {
  const browse = useLandLink("");
  const { query, failed, short, current, skeletons, list, pager } = usePagedList(
    myLandKey(address, "owned"),
    "LAND pages",
    (page) => fetchOwnedLandPage(address, page, { client: shopClient() }),
    (page) => page.results.length,
    (page) => page.results.filter(({ nft }) => left(nft)).map(({ nft }) => tokenKey(nft)),
  );
  const [params] = useSearchParams();
  const mine = bought.filter(({ purchase }) => purchase.kind === "token" && isEthereum(purchase.chainId as ChainId) && landCategoryOf(purchase.contractAddress));
  const first = itemsPageIndex(params) === 0;
  const listed = new Set(current?.results.map(({ nft }) => tokenKey(nft)));
  const shown = first ? mine.filter(({ purchase, row }) => purchase.standing === "done" && row && !listed.has(tokenKey(row.nft))) : [];
  const land = () => {
    const failure = failed ? <LoadFailure error={query.error} what="Your LAND" onRetry={() => void query.refetch()} /> : null;
    if (failure && shown.length === 0) return failure;
    if (!current && !failure) return <ShopInventorySkeleton label="Loading your LAND…" count={skeletons} />;
    const cards = withBought(current?.results ?? [], shown.flatMap(({ row }) => (row ? [row] : [])), ({ nft }) => nft, left);
    if (cards.length === 0) return <ShopNoOwnedLand browse={browse} />;
    return (
      <>
        <ShopOwnedLands>
          {cards.map(({ row, bought: isNew }, position) => (
            <LandCard key={tokenKey(row.nft)} result={row} position={position} owned status={isNew ? JUST_BOUGHT : undefined} />
          ))}
        </ShopOwnedLands>
        {failure}
        {short ? (
          <div className={gridPager.more}>
            <LoadFailure error={query.error} what="More of your LAND" onRetry={() => void query.refetch()} />
          </div>
        ) : null}
      </>
    );
  };
  return (
    <>
      <BoughtNotice bought={mine} shown={shown} onAgain={onAgain} />
      <div {...list}>{land()}</div>
      {pager}
    </>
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
    // The LAND's page stops waiting for a rental once it has it: one kept from before would say here that there is none.
    staleTime: 0,
  });
  const cards = useMemo(() => {
    const shown = (rows: RentedLand[]) => rows.map((land) => card(land, address));
    return query.data && { active: shown(query.data.active), ended: shown(query.data.ended) };
  }, [query.data, address]);
  const arriving = useRentalsArriving(address, query.data?.active ?? null, () => query.refetch());
  if (query.isError && !cards) return <LoadFailure error={query.error} what="The LAND you rented" onRetry={() => void query.refetch()} />;
  // One rented here that the list doesn't have yet: it isn't empty.
  if (!cards || (arriving && cards.active.length + cards.ended.length === 0)) return <ShopInventorySkeleton label="Loading the LAND you rented…" />;
  return <ShopRentedLands active={cards.active} ended={cards.ended} steps={STEPS} browse={browse} linkComponent={ChromeLink} />;
}

export function LandSection({ address, bought, left, onAgain, tab, onTab, onOpenFilters }: { address: string; bought: readonly Bought[]; left: Left; onAgain: () => void; tab: ShopLandTab; onTab: (tab: ShopLandTab) => void; onOpenFilters: () => void }) {
  return (
    <ShopLandTabs tab={tab} onTab={onTab} onOpenFilters={onOpenFilters}>
      {tab === "rented" ? <Rented address={address} /> : <OwnedLand address={address} bought={bought} left={left} onAgain={onAgain} />}
    </ShopLandTabs>
  );
}
