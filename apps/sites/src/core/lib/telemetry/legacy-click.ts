import { useEffect, useState } from "react";

import { collectCampaignParams } from "./campaign-params";
import { legacyAnalyticsReady, track, whenLegacyAnalyticsReady, type TrackContext } from "./track";
import { trackedUserDropped } from "./tracked-user";

export type LegacyAudit = { track_called_at: number; track_delivered_at: number; track_deferred: boolean };

export type LegacyTrackScope = {
  defer(fire: () => void): void;
  open(): void;
  close(): void;
};

export function createLegacyTrackScope(): LegacyTrackScope {
  const pending = new Set<() => void>();
  let open = true;
  return {
    defer(fire) {
      if (!open) return;
      let done = false;
      let cancel: (() => void) | null = null;
      cancel = whenLegacyAnalyticsReady(() => {
        done = true;
        if (cancel) pending.delete(cancel);
        fire();
      });
      if (!done) pending.add(cancel);
    },
    open() {
      open = true;
    },
    close() {
      open = false;
      for (const cancel of pending) cancel();
      pending.clear();
    },
  };
}

export function useLegacyTrackScope(): LegacyTrackScope {
  const [scope] = useState(createLegacyTrackScope);
  useEffect(() => {
    scope.open();
    return () => scope.close();
  }, [scope]);
  return scope;
}

export type LegacySession = { sid: string; userId?: string | null; scope: LegacyTrackScope };

export function sendLegacyDeferred(
  send: (audit: LegacyAudit, ctx: TrackContext) => void,
  { sid, userId, scope }: LegacySession,
  { conversion = false }: { conversion?: boolean } = {},
): void {
  const calledAt = Date.now();
  const deferred = !legacyAnalyticsReady();
  const fire = () => {
    // A sign-out in progress leaves the account out before root's data has reloaded without it.
    const user = userId && !trackedUserDropped() ? userId : undefined;
    send(
      // A conversion leaves at once, so its delivery is its call, as the legacy beacon reported it.
      { track_called_at: calledAt, track_delivered_at: conversion ? calledAt : Date.now(), track_deferred: deferred },
      { sid, ...(user ? { userId: user } : {}), legacy: true, ...(conversion ? { conversion: true } : {}) },
    );
  };
  if (conversion) fire();
  else scope.defer(fire);
}

export type LegacyClickPlace =
  | "Landing Catch The Vibe"
  | "Landing Explore"
  | "Landing Weekly Rituals"
  | "Creators Hero"
  | "Creators Why"
  | "Creators Create"
  | "Creators Live Scenes"
  | "Creators Connect"
  | "Creators Learn"
  | "Creators Blog"
  | "Creators Faqs";

export type LegacyClick = { place: LegacyClickPlace; section?: string; card?: string; tab?: string; title?: string };

export function trackLegacyClick(click: LegacyClick, session: LegacySession): void {
  try {
    const attributes = Object.fromEntries(
      Object.entries(click).filter(([, value]) => value !== undefined && value !== ""),
    ) as LegacyClick;
    const base = { ...collectCampaignParams(), ...attributes };
    sendLegacyDeferred((audit, ctx) => track("Click", { ...base, ...audit }, ctx), session);
  } catch {
    // Telemetry never breaks a click.
  }
}

export type LegacySectionViewed =
  | "Creators Why"
  | "Creators Create"
  | "Creators Live Scenes"
  | "Creators Connect"
  | "Creators Learn"
  | "Creators Blog"
  | "Creators Faqs";

const LEGACY_MOBILE_QUERY = "(max-width: 767.95px)";

export function trackSectionViewed(section: LegacySectionViewed, session: LegacySession): void {
  try {
    const mobile = typeof window.matchMedia === "function" && window.matchMedia(LEGACY_MOBILE_QUERY).matches;
    sendLegacyDeferred(
      (audit, ctx) => track("Section Viewed", { section_viewed: section, mobile, ...audit }, ctx),
      session,
    );
  } catch {
    // Telemetry never breaks a page.
  }
}
