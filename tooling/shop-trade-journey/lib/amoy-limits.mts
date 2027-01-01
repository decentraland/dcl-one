import { gasUnits } from "./plan.mts";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { claims, reserveAttempt } from "./email-budget.mts";

export type Action = "store" | "market" | "collection" | "buy" | "credits" | "resale" |
  "list" | "reprice" | "remove" | "offer" | "withdraw" | "accept" | "transfer" | "revoke";

export const cutoff = 70_000_000_000n;
function limit(mana: number, credits: number, ...actions: Action[]) {
  const calls = actions.filter(a => !["list", "reprice", "offer"].includes(a)).length;
  const gas = actions.reduce((sum, action) => sum + ({
    store: gasUnits("allow MANA"), market: gasUnits("allow MANA"), collection: gasUnits("allow items"),
    buy: gasUnits(mana === 2 ? "buy two new" : "buy new"), credits: gasUnits(credits === 8 ? "pay for two with Credits" : "pay with Credits"),
    resale: gasUnits("buy a token"), list: 0, reprice: 0, remove: gasUnits("cancel"), offer: 0,
    withdraw: gasUnits("cancel"), accept: gasUnits("buy a token"), transfer: gasUnits("transfer"), revoke: gasUnits("disallow"),
  })[action], 0);
  return { mana, credits, calls, gas, forecast: BigInt(gas) * cutoff, actions };
}

// The relay chooses its own gas. These figures bound the forecast, never the price inside a call.
export const limits: Record<string, ReturnType<typeof limit>> = {
  "UC-01i": limit(1, 0, "store", "buy"),
  "UC-07h": limit(2, 0, "buy"),
  "UC-11g": limit(1, 0, "market", "resale"),
  "UC-02b": limit(0, 4, "credits"),
  "UC-04e": limit(0, 4, "credits"),
  "UC-07j": limit(0, 8, "credits"),
  "UC-07k": limit(0, 8, "credits"),
  "UC-13f": limit(0, 0, "collection", "list"),
  "UC-14c": limit(0, 0, "remove", "reprice"),
  "UC-15c": limit(0, 0, "remove"),
  "UC-16h": limit(1, 0, "offer", "withdraw"),
  "UC-17c": limit(1, 0, "offer", "withdraw"),
  "UC-18c": limit(0, 0, "accept"),
  "UC-20e": limit(0, 0, "transfer"),
  "UC-21f": limit(0, 0, "revoke"),
};

export class Refused extends Error {}
export function requireAmoy(ok: unknown, label = "email-amoy-refused"): asserts ok {
  if (!ok) throw new Refused(label);
}

export function amoyCase(names: string[], filters: object, paid: boolean) {
  if (!paid || !names.some(id => Object.hasOwn(limits, id))) return;
  requireAmoy(names.length === 1 && !Object.keys(filters).length);
  return names[0];
}

/** UC-13f starts with the permission off, and the first account has it on since its first run. */
export const tagFor = (id: string) => id === "UC-04e" || id === "UC-13f" ? "amoy-card" : "amoy";
export const cardCase = (id: string) => id === "UC-04e" || id === "UC-07k";

// Leave a failed or crashed run locked until its effects have been reconciled by hand.
export function claimAmoy(id: string, login: string, dir?: string) {
  requireAmoy(Object.hasOwn(limits, id) && login.match(/^[^+@\s]+\+([a-z-]+)@[^@\s]+$/)?.[1] === tagFor(id));
  dir ??= claims();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = join(dir, "amoy-pending");
  try { closeSync(openSync(pending, "wx", 0o600)); }
  catch { throw new Error("email-account-locked"); }
  try {
    const lock = reserveAttempt(id, login, limits[id].forecast, dir);
    return { settled() { lock[Symbol.dispose](); unlinkSync(pending); } };
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}

export function rehearse(args: string[]) {
  if (!args.includes("--rehearse")) return false;
  requireAmoy(args.length === 2 && args.some(id => Object.hasOwn(limits, id)), "Use --rehearse with one Amoy case ID");
  return true;
}

export function noPending(dir = claims()) {
  try { statSync(join(dir, "amoy-pending")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  throw new Refused("Amoy reconciliation pending");
}
