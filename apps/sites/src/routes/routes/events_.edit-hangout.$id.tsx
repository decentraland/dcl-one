import { replace } from "react-router";

import { eventEditorHref } from "@/features/events/view";

import type { Route } from "./+types/events_.edit-hangout.$id";

export function loader({ request, params }: Route.LoaderArgs) {
  return replace(eventEditorHref(new URL(request.url), params.id));
}
