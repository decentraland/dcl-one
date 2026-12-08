import { data, redirect } from "react-router";

import { accountHostRedirect } from "@/data/lib/account/confirmation";

import type { Route } from "./+types/account_.$";

export function loader({ request }: Route.LoaderArgs) {
  const moved = accountHostRedirect(request);
  if (moved) throw redirect(moved);
  throw data(null, { status: 404, statusText: "Not Found" });
}

export default function AccountNotFound() {
  return null;
}
