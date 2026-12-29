import { z } from "zod";

import { communitiesUrl } from "../bases";
import { getJSON } from "../client";
import { CommunityListItemSchema } from "../generated-schemas/communities";

const DirectoryItem = CommunityListItemSchema.pick({
  id: true,
  name: true,
  description: true,
  ownerName: true,
  thumbnailUrl: true,
  membersCount: true,
}).extend({ privacy: z.enum(["public", "private"]) });

const Page = z.object({ data: z.object({ results: z.array(DirectoryItem), total: z.number() }) });
const PAGE_SIZE = 100;

/** The directory's rows, up to 200 communities, and how many there are. The social API caps each read at 100. */
export async function fetchCommunityDirectory(search: string, signal: AbortSignal) {
  const read = async (offset: number) => {
    const raw = await getJSON<unknown>("/v1/communities", {
      base: communitiesUrl(),
      query: { limit: PAGE_SIZE, offset, search: search || undefined },
      signal,
    });
    return Page.parse(raw).data;
  };

  const { results, total } = await read(0);
  const rows = new Map(results.map((row) => [row.id, row]));
  if (results.length === PAGE_SIZE && total > PAGE_SIZE) {
    const next = await read(PAGE_SIZE);
    for (const row of next.results) rows.set(row.id, row);
  }
  return { rows: [...rows.values()].sort((a, b) => b.membersCount - a.membersCount), total };
}
