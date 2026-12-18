import { REMOTE_FLAG, remoteFlagOn } from "@shop/discovery/lib/rolloutFlags";

import { dappsFlagsAnswer } from "../feature-flags.server";
import { orgResultSchema, parseOrgRequest } from "./org-catalog";
import { readOrgCatalog } from "./org-catalog.server";
import { ORG_MEDIA } from "./org-mannequin";
import { collectibleMedia, landMedia, seedOffers, withOrgMedia } from "./org-media.server";
import { listingsJson, PreviewError, servePreview } from "./org-transport.server";

export function catalogResource(request: Request) {
  return servePreview(request, false, async (signal) => {
    if (request.method !== "GET") throw new PreviewError(405);
    const input = parseOrgRequest(new URL(request.url));
    if (!input) throw new PreviewError(400);
    const flags = await dappsFlagsAnswer();
    const sales = remoteFlagOn(flags, REMOTE_FLAG.creatorSales);
    if (input.op === "items" && (input.deals || input.sort === "discount") && !sales) throw new PreviewError(403);

    const land = input.op === "land" || input.op === "lands";
    if (land && !remoteFlagOn(flags, REMOTE_FLAG.marketplaceFeatures)) throw new PreviewError(403);
    const page = await readOrgCatalog(input, sales, (path) => listingsJson(path, signal));
    await seedOffers(page.rows);
    if (land) {
      for (const row of page.rows) {
        if (row.category === "estate") row.image = `${ORG_MEDIA}/estates/${row.tokenId}`;
        else if (row.x != null && row.y != null) row.image = `${ORG_MEDIA}/parcels/${row.x}/${row.y}`;
      }
      return Response.json(orgResultSchema.parse(page));
    }
    return Response.json(orgResultSchema.parse(await withOrgMedia(page, input.op === "item", signal)));
  });
}

export function mediaResource(request: Request) {
  return servePreview(request, true, async (signal) => {
    const { pathname, search } = new URL(request.url);
    if (search || !pathname.startsWith(ORG_MEDIA + "/")) throw new PreviewError(400);
    const path = pathname.slice(ORG_MEDIA.length + 1);
    if (/^(?:parcels\/-?\d{1,3}\/-?\d{1,3}|estates\/\d{1,78})$/.test(path)) {
      if (request.method !== "GET") throw new PreviewError(405);
      if (!remoteFlagOn(await dappsFlagsAnswer(), REMOTE_FLAG.marketplaceFeatures)) throw new PreviewError(403);
      return landMedia(path, signal);
    }
    return collectibleMedia(request, pathname, signal);
  });
}
