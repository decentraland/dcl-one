import { getJSON } from "../client";
import type { Place } from "../schema";
import { LiveDataSchema, WCS_LIVE_DATA_PATH, wcsBase } from "../wcs";
import { fetchDestinations } from "./destinations";

/** Players in a place now: a Genesis City place reads its destinations row's `user_count`, the server's live count
    of everyone in the place (every parcel of a multi-parcel scene); a world reads the worlds live data.
    A read failure, a place the destinations feed does not return, or a row whose `connected_addresses` is null (the
    server could not count) is unknown (null); the page then shows the
    jump-in card. */
export async function loadLivePlayers(place: Place, opts: { signal?: AbortSignal } = {}): Promise<number | null> {
  try {
    if (place.world) {
      // As decentraland.org counts them: the live data's own count, whatever its observation time.
      const live = LiveDataSchema.parse(await getJSON<unknown>(WCS_LIVE_DATA_PATH, { base: wcsBase(), signal: opts.signal }));
      const name = place.world_name?.toLowerCase();
      return live.data.perWorld.find((w) => w.worldName.toLowerCase() === name)?.users ?? 0;
    }
    const { data } = await fetchDestinations({ ids: place.id, limit: 1, with_connected_users: true }, { signal: opts.signal });
    const row = data.find((r) => r.id === place.id);
    // The server answers `user_count: 0` with `connected_addresses: null` when it could not count: unknown, not empty.
    if (!row || row.connected_addresses === null) return null;
    return row.user_count;
  } catch {
    return null;
  }
}

/** decentraland.org never mounts the live viewer on a phone; the request's user agent says which one this is. */
export function isMobileRequest(request: Request): boolean {
  return /Mobi|Android|iPhone|iPad|iPod/i.test(request.headers.get("user-agent") ?? "");
}
