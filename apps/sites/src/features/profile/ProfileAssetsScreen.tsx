import { useState } from "react";

import {
  CollectiblesItem,
  CollectiblesPanel,
  NameRow,
  useCategoryTabs,
  useFocusNewRows,
  type CategoryOption,
  type CollectiblesState,
  AssetCard,
  NameActions,
  EmptyState,
  GeneralGrid,
  GeneralMapPin,
  GeneralSecondaryBarEmotes,
  GeneralSecondaryBarWearables,
  MenusMention,
  Button,
  useProfileCopy,
  type ProfileCopy,
} from "@dcl/one-ui";


import { SHOP_BASE } from "@/core/lib/shop/redirects";
import {
  OPTIONAL_ASSET_CATEGORIES,
  type AssetCategory,
} from "@/data/lib/catalyst/marketplace/profile-collectibles";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import { catalogueTotal, itemCreator, listText, loadedRows, loadMore, tokenHref, unreadyState, useRouterClick, ShopCardRouterLink } from "./collectibles";
import { useAssetCreators, useProfileAssetCategories, useProfileAssets } from "./hooks";
import { GET_A_NAME_HREF } from "./ProfileShell";

/** Where the owner's empty Assets sends them: the Shop. */
export const SHOP_HREF = SHOP_BASE;

export type ProfileAssetsScreenProps = {
  profile: ProfileVM;
};

const ICON = { size: 20, "aria-hidden": true } as const;

/** The category tabs, named in the site's language. */
function categoryTabs(copy: ProfileCopy["screens"]): CategoryOption<AssetCategory | null>[] {
  return [
    { value: null, label: copy.all },
    {
      value: "wearable",
      label: copy.wearables,
      icon: <GeneralSecondaryBarWearables {...ICON} />,
    },
    {
      value: "emote",
      label: copy.emotes,
      icon: <GeneralSecondaryBarEmotes {...ICON} />,
    },
    { value: "ens", label: copy.names, icon: <MenusMention {...ICON} /> },
    { value: "parcel", label: copy.lands, icon: <GeneralMapPin {...ICON} /> },
    { value: "estate", label: copy.estates, icon: <GeneralGrid {...ICON} /> },
  ];
}

/** The owner's Assets tab: every token they hold, or one category, a page at a time. */
export function ProfileAssetsScreen({ profile }: ProfileAssetsScreenProps) {
  const [selectedCategory, setCategory] = useState<AssetCategory | null>(null);
  const text = useProfileCopy();
  const copy = text.screens;
  const optional = useProfileAssetCategories(profile.address);
  // Names is always offered, so an owner without one reaches its empty state and the way to get one.
  const categories = categoryTabs(copy).filter(({ value }) =>
    value === "ens" ||
    !OPTIONAL_ASSET_CATEGORIES.some((category) => category === value) ||
    optional.some((category) => category === value),
  );
  const category = categories.some(({ value }) => value === selectedCategory) ? selectedCategory : null;
  if (category !== selectedCategory) setCategory(category);
  const query = useProfileAssets(profile.address, category);
  const { wallets, members } = useAssetCreators(query.data?.pages);
  const rows = query.data ? loadedRows(query.data) : [];
  const focus = useFocusNewRows(rows.length, query.dataUpdatedAt + query.errorUpdatedAt);
  const routerClick = useRouterClick();

  const { filters, panel } = useCategoryTabs(copy.assetsShown, categories, category, setCategory);

  const names = category === "ens";
  // Assets is only offered on the owner's own profile, so its empty state speaks to the owner.
  const state: CollectiblesState =
    unreadyState(
      query,
      rows,
      {
        noun: copy.assetsNoun,
        unavailable: copy.assetsUnavailable,
        unreadable: copy.assetsUnreadable,
        rows: names,
      },
      focus,
      listText(text),
    ) ??
    (!query.data || rows.length === 0
      ? names
        ? {
            kind: "empty",
            label: copy.noNamesTitle,
            children: (
              <EmptyState
                size="lg"
                iconWash
                icon={<MenusMention size={48} />}
                title={copy.noNamesTitle}
                titleAnnouncedSeparately
                subtitle={copy.noNamesSubtitle}
                actions={
                  <Button href={GET_A_NAME_HREF} onClick={routerClick(GET_A_NAME_HREF)} size="lg">
                    {text.getName}
                  </Button>
                }
              />
            ),
          }
        : category !== null
        ? { kind: "empty-note", message: copy.assetCount(0) }
        : {
            kind: "empty",
            label: copy.noAssetsTitle,
            children: (
              <EmptyState
                size="lg"
                iconWash
                icon={<GeneralSecondaryBarWearables size={48} />}
                title={copy.noAssetsTitle}
                titleAnnouncedSeparately
                subtitle={copy.noAssetsSubtitle}
                actions={
                  <Button href={SHOP_HREF} onClick={routerClick(SHOP_HREF)} size="lg">
                    {copy.goToShop}
                  </Button>
                }
              />
            ),
          }
      : {
          kind: "list",
          count: copy.assetCount(catalogueTotal(query.data)),
          layout: names ? "rows" : "grid",
          children: rows.map((asset) => (
            <CollectiblesItem key={asset.id}>
              {names ? (
                <NameRow
                  name={asset.name}
                  actions={<NameActions name={asset.name} view={tokenHref(asset)} navigate={routerClick} />}
                />
              ) : (
                <AssetCard
                  asset={asset}
                  creator={itemCreator(asset.urn && wallets.get(asset.urn), members)}
                  href={tokenHref(asset)}
                  navigate={routerClick}
                  linkComponent={ShopCardRouterLink}
                />
              )}
            </CollectiblesItem>
          )),
          listRef: focus.listRef,
          more: loadMore(query, copy.assetsNoun, () => focus.expectRowsFrom(rows.length)),
        });

  return (
    <CollectiblesPanel filters={filters} panel={panel} state={state} panelRef={focus.panelRef} />
  );
}
