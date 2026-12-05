import { useEffect } from "react";
import { useLocation } from "react-router";

import { embedEscapeHref, framedPathname, installEmbedGuards, isEmbedded } from "@/core/lib/embed";

export default function EmbedBridge() {
  const location = useLocation();

  useEffect(() => {
    if (!isEmbedded()) return;
    return installEmbedGuards(window);
  }, []);

  useEffect(() => {
    if (!isEmbedded()) return;
    const href = embedEscapeHref(location.pathname, location.search, location.hash);
    if (href && framedPathname(window) !== location.pathname) (window.top ?? window).location.assign(href);
  }, [location]);

  return null;
}
