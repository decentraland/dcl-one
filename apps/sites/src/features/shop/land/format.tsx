// Money and dates as the LAND and NAME screens print them. MANA is always its exact token amount
// (SHOP.md: a displayed conversion never changes a charge); these screens never print a credit price
// for LAND, an estate, a rental or a resale.

import { ShopManaMark as ManaMark, useCurrencyName, useCurrencyTipsOn } from "@dcl/one-ui";
import accessibility from "../ShopAccessibility.module.css";
import { sameAddress, shortAddress } from "@shop/model/address";
import { formatMana, type ManaWei } from "@shop/model/money";
import "./land.css";

/** Any amount, even one over what a contract takes: this only prints it, and a listing may carry one. A negative one is none. */
export function manaText(wei: bigint | string): string {
  const amount = typeof wei === "string" ? BigInt(wei) : wei;
  return amount < 0n ? "\u2014" : formatMana(amount as ManaWei, { group: true });
}

/**
 * The MANA mark and an exact amount; `network` picks the Ethereum or Polygon glyph. `text` is for the
 * map service's display number (the atlas tile price), which is not a charge.
 */
export function Mana({ wei, text, network = "ethereum", suffix }: { wei?: bigint | string; text?: string; network?: "ethereum" | "polygon"; suffix?: string }) {
  const value = wei !== undefined ? manaText(wei) : (text ?? "");
  // The mark's own name for this MANA, on the host's chains (Sepolia, Polygon Amoy on a test build): the title and the
  // read text say what the mark's tip says.
  const name = useCurrencyName({ network });
  const title = `${value} ${name}`;
  // While the mark names the currency on hover, the exact amount's title moves to the figure: one tip each.
  const tips = useCurrencyTipsOn();
  return (
    <span className="shop-land-mana" title={tips ? undefined : title}>
      <ManaMark size={14} network={network} />
      <span className="shop-land-mana__value" title={tips ? title : undefined}>
        {value}
      </span>
      <span className={accessibility.visuallyHidden}> {name}</span>
      {suffix ? <span className="shop-land-mana__suffix">{suffix}</span> : null}
    </span>
  );
}

/** The MANA a price is in, by the network its row names. */
export const manaNetwork = (network?: string) => (network === "MATIC" || network === "polygon" ? "polygon" : "ethereum");

/** The MANA a figure beside an (aria-hidden) mark is in, for assistive technology: " MANA on Ethereum". */
export function ManaName({ network = "ethereum" }: { network?: "ethereum" | "polygon" }) {
  return <span className={accessibility.visuallyHidden}> {useCurrencyName({ network })}</span>;
}

/** Who will operate a rented LAND: the account itself by its short address, anyone else by the whole one, to be checked. */
export function operatorText(operator: string, account: string | null | undefined): string {
  return sameAddress(operator, account) ? `You · ${shortAddress(operator)}` : operator;
}

const DATE = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric" });
const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "2-digit" });

export function dateText(ms: number): string {
  return DATE.format(new Date(ms));
}

export function shortDateText(ms: number): string {
  return SHORT.format(new Date(ms));
}

const MEDIUM = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" });

/** Such as "Dec 31, 2026". */
export function mediumDateText(ms: number): string {
  return MEDIUM.format(new Date(ms));
}

const RELATIVE = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const COUNTED = new Intl.RelativeTimeFormat("en-US", { numeric: "always" });

/**
 * "yesterday", "in 3 days", "2 hours ago"; `counted` says "1 day ago" and "in 1 day", as the item page's tables do.
 * Under an hour it counts minutes ("12 minutes ago"), and under a minute it says "now".
 */
export function relativeText(ms: number, now: number = Date.now(), { counted = false }: { counted?: boolean } = {}): string {
  const format = counted ? COUNTED : RELATIVE;
  const days = Math.round((ms - now) / 86_400_000);
  if (Math.abs(days) >= 1) return format.format(days, "day");
  const hours = Math.round((ms - now) / 3_600_000);
  if (Math.abs(hours) >= 1) return format.format(hours, "hour");
  const minutes = Math.round((ms - now) / 60_000);
  return minutes === 0 ? "now" : format.format(minutes, "minute");
}

/** Orders and listings carry expiry in seconds or milliseconds. */
export function epochMs(t: number): number {
  return t < 1e12 ? t * 1000 : t;
}

/** The days of a listing's periods, such as "7 days", "7 or 30 days" or "7, 30 or 90 days". */
export function periodDays(periods: readonly { maxDays: number }[]): string {
  const days = periods.map((p) => String(p.maxDays));
  const last = days.pop() ?? "";
  return `${days.length ? `${days.join(", ")} or ${last}` : last} ${!days.length && last === "1" ? "day" : "days"}`;
}
