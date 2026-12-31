export const holdExpiry = "An unused Credits hold expires automatically once the CreditUsed index has passed its expiry and the node sweeps it. Until then those Credits can remain unavailable.";

export const worldLimits = {
  "IW-02": { kind: "wearable", currency: "MANA", cap: 1 },
  "IW-03": { kind: "emote", currency: "MANA", cap: 1 },
  "IW-21": { kind: "wearable", currency: "Credits", cap: 3 },
  "IW-22": { kind: "emote", currency: "Credits", cap: 3 },
} as const;
export type WorldBuy = keyof typeof worldLimits;
export const paidWorld = (id: string): id is WorldBuy => Object.hasOwn(worldLimits, id);

export const storePurchase = (id: string) => id === "UC-01p" || id === "UC-07o";

/** Only explicitly named purchases, once each, can share this budget. */
export function batchMana(ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length) return;
  let amount = 0;
  for (const id of ids) {
    if (storePurchase(id)) amount += id === "UC-07o" ? 2 : 1;
    else if (paidWorld(id)) {
      if (worldLimits[id].currency === "MANA") amount += worldLimits[id].cap;
    } else return;
  }
  return amount;
}
