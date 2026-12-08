// from: shop@94584a5c:app/src/lib/urn.ts
// Item URNs for the preview, and the Catalyst that holds a URN list's content. The v2 node serves
// its own content, so the peer is the node (the host's base) unless the host names one per network
// (the browser host, the /play web host's shop/api/host.ts, reads `window.__SHOP_PEERS__ = { amoy: "https://peer.decentraland.zone" }`).

import type { CatalogItem } from "../../discovery/lib/catalogItem";
import { CHAIN, isPolygon } from "../../model/chain";

export type UrnNetwork = "matic" | "amoy";

export function itemUrn(item: Pick<CatalogItem, "contractAddress" | "itemId" | "chainId">): `urn:decentraland:${string}` | null {
  if (!item.itemId || !isPolygon(item.chainId)) return null;
  const net = item.chainId === CHAIN.AMOY ? "amoy" : "matic";
  return `urn:decentraland:${net}:collections-v2:${item.contractAddress.toLowerCase()}:${item.itemId}`;
}

export function itemIdFromUrn(urn: string): string | null {
  const match = urn.match(/collections-v2:(0x[0-9a-fA-F]{40}):(\d+)$/);
  return match ? `${match[1]!.toLowerCase()}-${match[2]}` : null;
}

export function urnNetwork(urns: string[], fallback: UrnNetwork = "matic"): UrnNetwork {
  for (const urn of urns) {
    if (urn.includes(":amoy:")) return "amoy";
    if (urn.includes(":matic:")) return "matic";
  }
  return fallback;
}

export type ShopPeers = { byNetwork: Partial<Record<UrnNetwork, string>>; base: string };

export function peerUrlFor(urns: string[], peers: ShopPeers): string {
  return (peers.byNetwork[urnNetwork(urns)] ?? peers.base).replace(/\/$/, "");
}
