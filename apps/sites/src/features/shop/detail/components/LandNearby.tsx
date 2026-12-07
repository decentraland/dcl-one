// Figma `shop-carousel` on the LAND page: Explore Nearby LAND, the LAND on sale nearest to this one (one card per
// estate), from the atlas tiles the page already holds. Nothing to show, no carousel.
import { useMemo } from "react";
import { Link } from "react-router";

import { ChromeLink, PagedRail, ShopLandCard } from "@dcl/one-ui";
import type { Tiles } from "@shop/land/tiles";
import { nodeMapImage } from "@web-core/thumbnail";
import { cardManaAmount } from "../../land/LandCard";
import { nearbyOnSale } from "../../land/landFacts";
import { tileHref } from "../../land/LandMap";

type Coord = { x: number; y: number };

const mapImage = (tile: { x: number; y: number; estateId: string | null }) =>
  nodeMapImage(tile.estateId ? `https://api.decentraland.org/v2/estates/${tile.estateId}/map.png` : `https://api.decentraland.org/v2/parcels/${tile.x}/${tile.y}/map.png`);

export default function LandNearby({ tiles, parcels, ownEstateId, chainId }: { tiles: Tiles | null; parcels: readonly Coord[]; ownEstateId: string | null; chainId: number }) {
  const nearby = useMemo(() => (tiles ? nearbyOnSale(tiles, parcels, ownEstateId) : []), [tiles, parcels, ownEstateId]);
  if (!nearby.length) return null;
  return (
    <section className="shop-landpdp__nearby" aria-labelledby="land-nearby-title" data-testid="land-nearby">
      <header className="shop-landpdp__section-head">
        <h2 id="land-nearby-title" className="shop-landpdp__section-title">
          Explore Nearby LAND
        </h2>
        <Link className="shop-landpdp__view-all" to="/shop/lands?isMap=true">
          View all
        </Link>
      </header>
      <PagedRail perPage={5} gap={16} variant="shop" dots previousLabel="Previous LAND" nextLabel="Next LAND" dotsLabel="Nearby LAND pages">
        {nearby.map(({ tile, size }, i) => {
          const name = tile.name?.trim() || (tile.estateId ? "Estate" : "Parcel");
          const location = tile.estateId ? `${size.toLocaleString("en-US")} LAND` : `${tile.x},${tile.y}`;
          return (
            <ShopLandCard
              key={tile.estateId ? `e${tile.estateId}` : tile.id}
              name={name}
              href={tileHref(tile, chainId)}
              linkLabel={`${name}, ${location}`}
              linkComponent={ChromeLink}
              image={mapImage(tile)}
              position={i}
              network="ethereum"
              sale={tile.price !== null ? cardManaAmount(tile.price) : undefined}
              location={location}
              kind={tile.estateId ? "estate" : "parcel"}
            />
          );
        })}
      </PagedRail>
    </section>
  );
}
