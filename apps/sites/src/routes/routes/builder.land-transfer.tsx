import { redirect } from "react-router";

import { landRedirectTarget } from "@/core/lib/shop/land-redirects";

import type { Route } from "./+types/builder.land-transfer";

// The Builder's per-LAND transfer URL: the Shop page of the LAND it names, else the Creator Hub's LAND list.
export async function loader({ request }: Route.LoaderArgs) {
  return redirect(landRedirectTarget("transfer", new URL(request.url).search), 308);
}
