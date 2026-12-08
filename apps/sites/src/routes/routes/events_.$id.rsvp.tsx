import { redirect } from "react-router";

import { legacyEventsHref } from "@/features/events/view";

export function loader({ request, params }: { request: Request; params: { id?: string } }) {
  const url = new URL(request.url);
  url.searchParams.delete("step");
  return redirect(legacyEventsHref(url, params.id?.trim() || undefined));
}
