import { replace } from "react-router";

import { eventEditorHref } from "@/features/events/view";

export function loader({ request }: { request: Request }) {
  return replace(eventEditorHref(new URL(request.url)));
}
