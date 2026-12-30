import { createContext, useContext } from "react";
import { Link } from "react-router";
import type { ShopCardLinkProps } from "@dcl/one-ui";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";

import { reportItemClicked, type CardPlace } from "../../market/lib/funnelEvents";

export const DetailItem = createContext<CatalogItem | null>(null);
/** The list the card is in and its place there, for the click's report. */
export const DetailPlace = createContext<CardPlace | null>(null);

export function CardLink({ href, ...props }: ShopCardLinkProps) {
  const item = useContext(DetailItem);
  const place = useContext(DetailPlace);
  if (!item) return <Link {...props} to={href} />;
  return (
    <Link
      {...props}
      to={href}
      state={{ item }}
      prefetch="viewport"
      data-testid={props["aria-hidden"] ? undefined : "card-link"}
      onClick={(event) => {
        props.onClick?.(event);
        if (place) void reportItemClicked({ contract: item.contractAddress, itemId: item.itemId ?? undefined, tokenId: item.tokenId, priceCredits: item.priceCredits, ...place });
      }}
    />
  );
}
