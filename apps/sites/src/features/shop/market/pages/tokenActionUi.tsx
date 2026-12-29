// from: marketplace@3bf3662f:webapp/src/components/AssetAction (AssetAction.css),
//       lib/date (formatDistanceToNow)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import type { CSSProperties, ReactNode } from "react";

import { rarityMedia } from "@shop/discovery/lib/rarity";
import { isPolygon } from "@shop/model/chain";
import { formatDate } from "../components/kit";
import "./tokenactions.css";

export function TokenActionRoot({ children, rarity }: { children: ReactNode; rarity?: string | null }) {
  const media = rarity ? rarityMedia(rarity) : "none";
  return (
    <div className="shop-ta" style={media !== "none" ? ({ "--ta-media": `${media}, #242129` } as CSSProperties) : undefined}>
      {children}
    </div>
  );
}

export function manaNetwork(chainId: number): "polygon" | "ethereum" {
  return isPolygon(chainId) ? "polygon" : "ethereum";
}

const UNITS: [number, string][] = [
  [365 * 86_400_000, "year"],
  [30 * 86_400_000, "month"],
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
];

export function distanceToNow(ms: number, { addSuffix = false, now = Date.now() }: { addSuffix?: boolean; now?: number } = {}): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  let text = "less than a minute";
  for (const [size, unit] of UNITS) {
    // In months until it is two years: a year and a half would round to one or to two.
    if (abs >= (unit === "year" ? 2 * size : size)) {
      const n = Math.round(abs / size);
      text = `${unit === "hour" || unit === "month" || unit === "year" ? "about " : ""}${n} ${unit}${n === 1 ? "" : "s"}`;
      break;
    }
  }
  if (!addSuffix) return text;
  return diff < 0 ? `${text} ago` : `in ${text}`;
}

export function dateInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The last second of the day a date input names, where the user is: what they sign stays open through that whole day. */
export function dateInputMs(value: string): number {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y!, (m ?? 1) - 1, (d ?? 1) + 1).getTime() - 1000;
}

/** Whether the day a date input names comes after today, where the user is: the first one a form takes. */
export function dateAfterToday(value: string, now: number): boolean {
  return value > dateInputValue(now);
}

const HOUR_MS = 3_600_000;
/** How long after it is sent the node lets an offer or a listing end. */
const MAX_DAYS = 730;

/**
 * The last day a form takes for an offer or a listing, where the user is. The node takes one that ends up to 730 days after
 * it is sent, so this day ends more than an hour before that: usually 729 days ahead. `days`: another limit a node has.
 */
export function lastDateInput(now: number, days = MAX_DAYS): string {
  const limit = new Date(now + days * 24 * HOUR_MS - HOUR_MS);
  return dateInputValue(new Date(limit.getFullYear(), limit.getMonth(), limit.getDate() - 1).getTime());
}

const tooFar = (last: string) => `Choose a date up to ${formatDate(dateInputMs(last))}.`;

/**
 * What the date field says, for the node's own refusal of a date it takes no trade for, by the limit it names; null for any
 * other error. The form already holds a date to `MAX_DAYS` by this device's clock: one refused at that limit all the same
 * means that this clock runs ahead, so no day worked out from it is named.
 */
export function dateRefused(error: unknown, now = Date.now()): string | null {
  const days = /^the trade must expire within (\d{1,5}) days$/.exec((error as Error | null)?.message ?? "")?.[1];
  if (!days) return null;
  return Number(days) < MAX_DAYS ? tooFar(lastDateInput(now, Number(days))) : "That date is too far ahead. Choose an earlier one, or check the date and time on this device.";
}

/** Why an offer or a listing can't end on the day a date input names, as its field says it; undefined when it can. */
export function dateProblem(value: string, now: number): string | undefined {
  if (value === "") return "Choose an expiration date.";
  // First, and by its time: a year of more than four digits doesn't sort as text.
  // One past the last day a date can hold has no time at all.
  const last = lastDateInput(now);
  if (!(dateInputMs(value) <= dateInputMs(last))) return tooFar(last);
  return dateAfterToday(value, now) ? undefined : "Choose a date after today.";
}
