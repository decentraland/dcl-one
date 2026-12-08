import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { Fragment, StrictMode, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { vi } from "vitest";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { CatalystError, postJSON, signedGetJSON } from "@/data/lib/catalyst/client";
import type { EventProfile, ManagedEvent } from "@/data/lib/catalyst/places/event-management";

export const MODERATOR = "0x1111111111111111111111111111111111111111";
export const CREATOR = "0x5555555555555555555555555555555555555555";

export function makeIdentity(signer = MODERATOR): AuthIdentity {
  return { signer, ephemeral: { address: "0x2222222222222222222222222222222222222222", privateKey: "0x01" }, expiration: "2099-01-01T00:00:00Z", authChain: [] };
}

export function makeEvent(overrides: Partial<ManagedEvent> = {}): ManagedEvent {
  return {
    id: "pending-one", name: "Moon concert", image: "https://example.com/cover.png", image_vertical: null, description: "A concert",
    start_at: "2099-01-01T18:00:00Z", finish_at: "2099-01-01T20:00:00Z", next_start_at: null, next_finish_at: null, duration: null,
    all_day: false, x: 0, y: 0, server: "moon.dcl.eth", url: null, user: CREATOR, user_name: "Luna",
    estate_id: null, estate_name: null, scene_name: null, approved: false, rejected: false,
    highlighted: false, trending: false, world: true, recurrent: false, recurrent_frequency: null,
    recurrent_weekday_mask: 0, recurrent_month_mask: 0, recurrent_interval: 1, recurrent_setpos: null,
    recurrent_monthday: null, recurrent_count: null, recurrent_until: null, recurrent_dates: [],
    categories: [], schedules: [], total_attendees: 0, latest_attendees: [], coordinates: [0, 0],
    position: [0, 0], live: false, attending: false, place_id: null, community_id: null,
    featured_item: null, created_at: null, updated_at: new Date().toISOString(), approved_by: null, rejected_by: null,
    rejection_reason: null, deleted_by_user: false, deleted_by_admin: false, deleted_by: null,
    deleted_at: null, deleted_reason: null, previous_place_id: null,
    ...overrides,
  };
}

export type FakeEventsApi = {
  profile: EventProfile;
  profiles: EventProfile[] | "forbidden";
  events: ManagedEvent[];
  settings?: Record<string, EventProfile>;
  failNext: Partial<Record<"profile" | "profiles" | "events" | "moderate" | "settings" | "save", Error>>;
};

export function fakeEventsApi(api: FakeEventsApi) {
  const take = (kind: keyof FakeEventsApi["failNext"]) => {
    const error = api.failNext[kind];
    delete api.failNext[kind];
    if (error) throw error;
  };
  vi.mocked(signedGetJSON).mockImplementation(async (path: string) => {
    if (path === "/events/api/profiles/me/settings") {
      take("profile");
      return { ok: true, data: api.profile } as never;
    }
    if (path === "/events/api/profiles/settings") {
      take("profiles");
      if (api.profiles === "forbidden") throw new CatalystError("Forbidden", path, 403);
      return { ok: true, data: api.profiles } as never;
    }
    if (path === "/events/api/events") {
      take("events");
      return { ok: true, data: api.events } as never;
    }
    const wallet = /^\/events\/api\/profiles\/(0x[0-9a-f]{40})\/settings$/.exec(path);
    if (wallet) {
      take("settings");
      const listed = Array.isArray(api.profiles) ? api.profiles.find((entry) => entry.user.toLowerCase() === wallet[1]) : undefined;
      return { ok: true, data: api.settings?.[wallet[1]!] ?? listed ?? null } as never;
    }
    throw new Error(`Unexpected read ${path}`);
  });
  vi.mocked(postJSON).mockImplementation(async (path: string, body: unknown) => {
    const moderated = /^\/events\/api\/events\/([^/]+)$/.exec(path);
    if (moderated) {
      take("moderate");
      return { ok: true, data: moderate(api, decodeURIComponent(moderated[1]!), body as { approved?: boolean; rejected?: boolean }) } as never;
    }
    const profile = /^\/events\/api\/profiles\/([^/]+)\/settings$/.exec(path);
    if (profile) {
      take("save");
      return { ok: true, data: { user: profile[1], permissions: (body as { permissions: string[] }).permissions } } as never;
    }
    throw new Error(`Unexpected write ${path}`);
  });
}

/**
 * The API's signed event PATCH rules (explore `events/writes.rs`): another creator's event needs `edit_any_event`; `approved` needs
 * `approve_any_event` or the owner's `approve_own_event`; `rejected` needs the owner or `edit_any_event`. A field the account may not set is ignored.
 */
function moderate(api: FakeEventsApi, id: string, patch: { approved?: boolean; rejected?: boolean }) {
  const event = api.events.find((candidate) => candidate.id === id);
  if (!event) throw new CatalystError("Not found", id, 404);
  const has = (permission: string) => api.profile.permissions.includes(permission);
  const owner = (event.user ?? "").toLowerCase() === api.profile.user.toLowerCase();
  if (!owner && !has("edit_any_event")) throw new CatalystError("You don't have permission to edit this event", id, 403);
  const approves = has("approve_any_event") || (owner && has("approve_own_event"));
  const rejects = owner || has("edit_any_event");
  const rejected = rejects && patch.rejected !== undefined ? patch.rejected : event.rejected;
  const approved = approves && patch.approved !== undefined ? patch.approved : event.approved;
  return { approved: rejected ? false : approved, rejected };
}

export const readsOf = (path: string) => vi.mocked(signedGetJSON).mock.calls.filter(([called]) => called === path).length;

function Location() {
  const location = useLocation();
  return <output aria-label="Location">{location.pathname + location.search}</output>;
}

export const currentPath = () => screen.getByRole("status", { name: "Location" }).textContent;

export function renderAdminPage(page: ReactElement, path: string, { strict = false, client = new QueryClient({ defaultOptions: { queries: { retry: false } } }) } = {}) {
  const Wrap = strict ? StrictMode : Fragment;
  const view = render(
    <Wrap>
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/events" element={<p>Events home</p>} />
          <Route path="/events/edit-event/:id" element={<p>Edit page</p>} />
          <Route path="*" element={page} />
        </Routes>
        <Location />
      </MemoryRouter>
    </QueryClientProvider>
    </Wrap>,
  );
  return { client, view };
}
