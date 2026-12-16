import { CREDIT_PACKS, type CreditPack } from "@shop/credits/packs";
import packStack1 from "./assets/pack-stack1-512.webp?url";
import packStack2 from "./assets/pack-stack2-512.webp?url";
import packStack3 from "./assets/pack-stack3-512.webp?url";
import packChest from "./assets/pack-chest-512.webp?url";

const PACK_ART_ORDER = [packStack1, packStack2, packStack3, packChest];
const PACK_ART: Record<string, string> = { pack_5: packStack1, pack_10: packStack2, pack_25: packStack3, pack_50: packChest };

/** A pack's bundled picture: its own, else the one for its place in the list. */
export function bundledArtFor(pack: CreditPack, index: number): string {
  return PACK_ART[pack.id] ?? PACK_ART_ORDER[index % PACK_ART_ORDER.length]!;
}

/**
 * The picture of the pack that grants `credits`: the catalogue's own, else its bundled one. An amount no pack grants
 * takes the largest pack under it, or the smallest there is. Without a catalogue at hand, the bundled one, which mirrors
 * the node's.
 */
export function grantedPackArt(credits: number, packs: CreditPack[] = CREDIT_PACKS): string {
  const catalogue = packs.length > 0 ? packs : CREDIT_PACKS;
  const under = catalogue.filter((p) => p.credits <= credits);
  const pack = under.length > 0 ? under.reduce((a, b) => (b.credits > a.credits ? b : a)) : catalogue.reduce((a, b) => (b.credits < a.credits ? b : a));
  return pack.artUrl ?? bundledArtFor(pack, catalogue.indexOf(pack));
}
