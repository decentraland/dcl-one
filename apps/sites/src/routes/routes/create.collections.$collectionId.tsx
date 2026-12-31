import type { SitesLocaleHandle } from "@dcl/one-ui";

import { pageLoader, type PageDefaults } from "@/core/lib/telemetry/page-loader";
import { creatorsPageMeta } from "@/core/lib/seo/creator-hub-meta";
import CreatorsShell from "@/features/creators/CreatorsShell";

import { metaLocale } from "../lib/meta-locale";
import type { Route } from "./+types/create.collections.$collectionId";

export const handle = { sitesLocalized: true } satisfies SitesLocaleHandle;

export function meta({ matches }: Route.MetaArgs) {
  return creatorsPageMeta("collection", metaLocale(matches));
}

const FALLBACK: PageDefaults = { variant: "collection" };

// The page's data loads in the browser: builder-server needs requests signed by the visitor's session.
export async function loader({ request, context }: Route.LoaderArgs) {
  const { sid, wrap } = await pageLoader(request, context, FALLBACK);
  return wrap({ sid });
}

export default function CreateCollectionRoute({ loaderData }: Route.ComponentProps) {
  return <CreatorsShell page="collection" sid={loaderData.sid} />;
}
