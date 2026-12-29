// What a command line asks of the scenarios' runner, and when a batch that sends stops.
import { formatEther } from "viem";
import type { Place } from "./places.mts";
import { coins } from "./report.mts";

export type Mode = {
  /** Whether it may send transactions, and signatures that cost gas to take back. Only `--spend-gas`, whole, says so. */
  gas: boolean;
  /** Whether its wallets decline all of that. */
  holds: boolean;
  /** How many run at the same time. Each spends the same two wallets' tokens and permissions when it sends, so then it is one. */
  atOnce: number;
  /** What is left: `all`, `--preflight`, or the ids to run. */
  names: string[];
};

export function modeOf(args: string[]): Mode {
  const gas = args.includes("--spend-gas");
  const asked = Number(args.find((a) => a.startsWith("--at-once="))?.split("=")[1] ?? 3);
  if (!Number.isInteger(asked) || asked < 1 || asked > 6) throw new Error("--at-once takes a number from 1 to 6");
  return { gas, holds: !gas, atOnce: gas ? 1 : asked, names: args.filter((a) => a !== "--spend-gas" && !a.startsWith("--at-once=")) };
}

/** The relay pays for most of what the Shop sends: with less than this, a run could stop halfway. */
const LEAST_RELAY_POL = 0.1;
/** Why a batch that spends gas starts no other run there, or null. `relay`: what the relay's account holds, where the site names
 * it and the run needs it. */
export function whyStop(spent: number, limit: number, relay: bigint | null, coin: Place["coin"] = "POL"): string | null {
  if (spent > limit) return `the batch already spent ${coins(spent, { coin })} on gas, over its limit of ${limit}`;
  const left = relay === null ? null : Number(formatEther(relay));
  return left !== null && left < LEAST_RELAY_POL ? `the relay has ${left.toFixed(3)} POL left, and under ${LEAST_RELAY_POL} a run could stop halfway` : null;
}
