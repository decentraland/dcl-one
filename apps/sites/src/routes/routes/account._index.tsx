import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";

import { breakpoints, useMediaQuery } from "@dcl/one-ui";

/**
 * `/account`: on a phone the layout shows the section menu on its own. From 1024px the menu is a rail
 * beside a section, so the settings open on notifications.
 */
export default function AccountIndex() {
  const isDesktop = useMediaQuery(`(min-width: ${breakpoints.desktop}px)`);
  const navigate = useNavigate();
  const { search, state } = useLocation();

  useEffect(() => {
    if (isDesktop) {
      void navigate(`/account/notifications${search}`, { replace: true, state });
    }
  }, [isDesktop, navigate, search, state]);

  return null;
}
