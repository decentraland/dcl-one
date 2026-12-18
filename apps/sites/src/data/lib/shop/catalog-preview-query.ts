import { queryOptions } from "@tanstack/react-query";
import { orgApiUrl, orgResultSchema, type OrgRequest } from "./org-catalog";

export class CatalogPreviewError extends Error {
  constructor(readonly status: number) {
    super("Catalog preview failed");
  }
}

// Never admit a preview into the local Shop's discovery or checkout caches. Dropping the last
// observer cancels the request and releases the result, including its expiring media URLs.
export function catalogPreviewQuery(input: OrgRequest, creatorSales: boolean) {
  return queryOptions({
    queryKey: ["shop-catalog-preview", "org", input, creatorSales] as const,
    queryFn: async ({ signal }) => {
      const response = await fetch(orgApiUrl(input), {
        signal,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new CatalogPreviewError(response.status);
      }
      return orgResultSchema.parse(await response.json());
    },
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
