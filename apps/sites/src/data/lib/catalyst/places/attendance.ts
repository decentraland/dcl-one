import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";

import type { AuthIdentity } from "../../auth/types";
import { postJSON, signedGetJSON } from "../client";
import { eventsApiPath } from "../typed";

export const ATTENDANCE_STALE_MS = 30_000;

export const attendanceKeys = {
  attending: (account: string, eventId: string) => ["private", account.toLowerCase(), "attendance", eventId] as const,
  list: (account: string) => ["private", account.toLowerCase(), "attendance", "list"] as const,
};

const AttendingEnvelope = z.object({ data: z.object({ attending: z.boolean() }).passthrough() }).passthrough();

async function fetchAttending(identity: AuthIdentity, eventId: string, signal?: AbortSignal): Promise<boolean> {
  const raw = await signedGetJSON(eventsApiPath("get", "/api/events/{event_id}", { event_id: eventId }), {
    identity,
    signal,
  });
  return AttendingEnvelope.parse(raw).data.attending;
}

const AttendingListEnvelope = z
  .object({ data: z.array(z.object({ id: z.string(), attending: z.boolean() }).passthrough()) })
  .passthrough();

/**
 * Ids of the unfinished events the member attends: the endpoint answers every one, so only `attending`-flagged ones are kept.
 */
async function fetchAttendingIds(identity: AuthIdentity, signal?: AbortSignal): Promise<string[]> {
  const raw = await signedGetJSON(eventsApiPath("get", "/api/events/attending"), { identity, signal });
  return AttendingListEnvelope.parse(raw)
    .data.filter((event) => event.attending)
    .map((event) => event.id);
}

export const attendingListQuery = (identity: AuthIdentity) =>
  queryOptions({
    queryKey: attendanceKeys.list(identity.signer),
    staleTime: ATTENDANCE_STALE_MS,
    queryFn: ({ signal }) => fetchAttendingIds(identity, signal),
  });

export const attendingQuery = (identity: AuthIdentity, eventId: string) =>
  queryOptions({
    queryKey: attendanceKeys.attending(identity.signer, eventId),
    staleTime: ATTENDANCE_STALE_MS,
    queryFn: ({ signal }) => fetchAttending(identity, eventId, signal),
  });

export function writeAttendance(
  identity: AuthIdentity,
  eventId: string,
  going: boolean,
  signal?: AbortSignal,
): Promise<unknown> {
  const path = eventsApiPath(going ? "post" : "delete", "/api/events/{event_id}/attendees", { event_id: eventId });
  return postJSON<unknown>(path, undefined, { identity, method: going ? "POST" : "DELETE", signal });
}
