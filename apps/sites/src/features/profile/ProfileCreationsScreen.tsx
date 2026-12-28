import { useState } from "react";

import {
  CollectiblesItem,
  CollectiblesPanel,
  useCategoryTabs,
  useFocusNewRows,
  ViewAllLink,
  type CategoryOption,
  type CollectiblesState,
  BackpackUpperBody,
  GeneralSecondaryBarEmotes,
  type ShopCardCreator,
  useProfileCopy,
  type ProfileCopy,
} from "@dcl/one-ui";


import { accountPage } from "@/core/lib/shop/redirects";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { CreationsCategory } from "@/data/lib/catalyst/marketplace/profile-collectibles";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";
import { DEFAULT_CREATIONS_CATEGORY } from "@/data/lib/profile/queries";

import { CollectibleLink, catalogueTotal, CreationCard, listText, loadedRows, loadMore, unreadyState } from "./collectibles";
import { useProfileCreations } from "./hooks";

export type ProfileCreationsScreenProps = {
  profile: ProfileVM;
  own: boolean;
};

/** The Shop page listing everything a creator has published, the source's "View all". */
export function creatorShopHref(address: string): string {
  return accountPage(address);
}

/** The profile's name, or its short address while it has none. */
function displayName(profile: ProfileVM): string {
  return profile.name && profile.name !== profile.address ? profile.name : shortAddress(profile.address);
}

/** The category tabs, named in the site's language. */
function categoryTabs(copy: ProfileCopy["screens"]): CategoryOption<CreationsCategory>[] {
  return [
    {
      value: "wearable",
      label: copy.wearables,
      icon: <BackpackUpperBody size={20} aria-hidden="true" />,
    },
    {
      value: "emote",
      label: copy.emotes,
      icon: <GeneralSecondaryBarEmotes size={20} aria-hidden="true" />,
    },
  ];
}

/** The profile's Creations tab: the wearables or emotes a member published, a page at a time. */
export function ProfileCreationsScreen({ profile, own }: ProfileCreationsScreenProps) {
  const [category, setCategory] = useState<CreationsCategory>(DEFAULT_CREATIONS_CATEGORY);
  const text = useProfileCopy();
  const copy = text.screens;
  const query = useProfileCreations(profile.address, category);
  const rows = query.data ? loadedRows(query.data) : [];
  const focus = useFocusNewRows(rows.length, query.dataUpdatedAt + query.errorUpdatedAt);
  const creator: ShopCardCreator = {
    name: displayName(profile),
    picture: profile.avatarUrl || undefined,
    color: profile.nameColor,
  };

  const { filters, panel } = useCategoryTabs(copy.creationsShown, categoryTabs(copy), category, setCategory);

  const viewAll = (
    <ViewAllLink href={creatorShopHref(profile.address)} label={copy.viewAll} linkComponent={CollectibleLink} />
  );

  const state: CollectiblesState =
    unreadyState(
      query,
      rows,
      {
        noun: copy.creationsNoun,
        unavailable: copy.creationsUnavailable,
        unreadable: copy.creationsUnreadable,
        showCount: false,
      },
      focus,
      listText(text),
    ) ??
    (rows.length === 0 || !query.data
      ? {
          kind: "empty-note",
          message: own ? copy.ownCreationsEmpty : copy.memberCreationsEmpty,
        }
      : {
          kind: "list",
          // The source shows no count here; it is only announced.
          count: copy.creationCount(rows.length, catalogueTotal(query.data)),
          showCount: false,
          children: rows.map((item) => (
            <CollectiblesItem key={item.id}>
              <CreationCard item={item} creator={creator} />
            </CollectiblesItem>
          )),
          listRef: focus.listRef,
          more: loadMore(query, copy.creationsNoun, () => focus.expectRowsFrom(rows.length)),
        });

  return (
    <CollectiblesPanel creations filters={filters} aside={viewAll} panel={panel} state={state} panelRef={focus.panelRef} />
  );
}
