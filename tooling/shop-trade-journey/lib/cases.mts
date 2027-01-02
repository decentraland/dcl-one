// Every use case of the catalogue, in its order.
import type { Scenario } from "./scenarios.mts";
import { CART_AND_CREDITS, paidReprice } from "./cases-cart.mts";
import { localOffer } from "./local-offers.mts";
import { BUY_NEW } from "./cases-new.mts";
import { withHats } from "./creator.mts";
import { CREATOR_AND_BELL } from "./cases-creator.mts";
import { LOOKING } from "./cases-browse.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { loopbackAnvil, type Nodes } from "./funding.mts";
import { ON_ETHEREUM } from "./cases-ethereum.mts";
import { CHOICES } from "./polygon-fee.mts";
import { CANCELLED } from "./cases-cancelled.mts";
import { NEW_CARDS, newCards } from "./new-cards.mts";
import { cancelledLocal } from "./cancelled-gate.mts";
import { BROWSE_WORLD } from "./world-browse.mts";
import { WORLD_BALANCE } from "./world-balance.mts";
import { WORLD_CART } from "./world-cart.mts";
import { WORLD_PAID } from "./world-paid.mts";
import { WORLD_PURCHASES } from "./world-purchase.mts";
import { WORLD_CHOICES } from "./world-choice.mts";
import { WORLD_NAME } from "./world-name.mts";
import { WORLD } from "./cases-world.mts";
import { RETRIES } from "./polygon-retry.mts";
import { POLYGON } from "./cases-polygon.mts";
import { TRADES } from "./cases-trade.mts";
import { CANNOT_SIGN } from "./cases-wallet.mts";

/** Keep the same blocked rows in a plan and a run. Only probe a local node when requested. */
export async function localShopCases(selected: Scenario[], nodes: Nodes, enabled: boolean): Promise<Scenario[]> {
  if (!selected.some((s) => s.localOnly)) return selected;
  if (enabled && (await Promise.all([nodes.Amoy, nodes.Sepolia].map(({ chain, rpc }) =>
    chain.transport.url === rpc && loopbackAnvil(chain)))).every(Boolean)) return selected;
  return selected.map((s) => s.localOnly ? { ...s, mayBeFreed: undefined, pending: async () => "the isolated local Shop on Anvil" } : s);
}

/** Only a paid selection or its plan can use these variants. Never mutate the no-send catalogue. */
export async function localPaidCases(nodes: Nodes, enabled: boolean, origin: string, configured?: string, only?: string): Promise<readonly Scenario[]> {
  if (!enabled || origin !== configured || !/^https:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin)) return CASES;
  const verified = await Promise.all([AMOY, SEPOLIA].map(place => {
    const { chain, rpc } = nodes[place.name];
    return chain.chain.id === place.chain.id && chain.transport.url === rpc && loopbackAnvil(chain, place.chain.id);
  }));
  if (!verified.every(Boolean)) return CASES;
  return CASES.map(s => {
    if (s.id === only && (cancelledLocal(only) || newCards(only))) return { ...s, sends: "alone", pending: undefined };
    if (s.id === "UC-18n") return { ...s, sends: "alone" };
    if (s.id === "UC-08g") return {
      ...s, localOnly: true, sends: "alone", needs: price => ({ a: 3n * price, b: 0n }),
      note: "The first quote shows the second item at half price. A pays the Store's real total.", steps: c => c.gas ? paidReprice(c) : s.steps(c),
    };
    if (s.id === "UC-16c" || s.id === "UC-43a" || s.id === "UC-44a") {
      const kind = s.id === "UC-16c" ? "item" : s.id === "UC-43a" ? "mask" : "Estate";
      return {
        ...s, localOnly: true, sends: "both", roles: { a: kind === "item" ? "holds a copy" : "owns it", b: "makes the offer" },
        note: "B signs an offer, A sees it and B cancels it.", steps: c => c.gas ? localOffer(c, kind) : s.steps(c),
      };
    }
    return s;
  });
}

const existing: readonly Scenario[] = [...BUY_NEW, ...CART_AND_CREDITS, ...TRADES, ...CREATOR_AND_BELL, ...ON_ETHEREUM, ...LOOKING, ...CANNOT_SIGN, ...WORLD, ...WORLD_PAID.slice(0, 2), ...WORLD_PURCHASES, ...WORLD_BALANCE, BROWSE_WORLD, WORLD_CART, WORLD_NAME, ...WORLD_CHOICES, ...WORLD_PAID.slice(2)];
export const CASES: readonly Scenario[] = existing.map(withHats).flatMap((s, i) => {
  const group = s.id.slice(0, 5);
  return existing[i + 1]?.id.startsWith(group) ? [s] : [s, ...[...POLYGON, ...RETRIES, ...CHOICES, ...CANCELLED, ...NEW_CARDS].filter(p => p.id.startsWith(group)).sort((a, b) => a.id.localeCompare(b.id))];
});
