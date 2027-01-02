import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { hex, pins, type Read } from "./stack-cache.mts";

/** Where the answers go when a check fails. No run loads this file. */
export const refusedCredits = "refused-credits.json";

/** The code of dcl-one's CreditsManager at the pinned block, and nothing else. What else it needs is worked out from this code. */
export const creditsReads = (): Read[] => [{ method: "eth_getCode", params: [AMOY_CREDITS_MANAGER.toLowerCase(), hex(pins.amoy.block)] }];

export function creditsProblem(rows: [Read, unknown][]) {
  const code = rows.find(([r]) => r.method === "eth_getCode")?.[1];
  if (!/^0x[0-9a-f]{2}/i.test(String(code))) return "CreditsManager has no code";
}
