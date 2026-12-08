import { redirect } from "react-router";

import { landRedirectTarget } from "@/core/lib/shop/land-redirects";

import type { Route } from "./+types/builder.land-assign-ens";

// The Builder's per-LAND assign-ens URL: the Shop page of the LAND it names, else the Creator Hub's LAND list.
export async function loader({ request }: Route.LoaderArgs) {
  return redirect(landRedirectTarget("assign-ens", new URL(request.url).search), 308);
}
