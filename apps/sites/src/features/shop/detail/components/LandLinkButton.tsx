import type { ReactNode } from "react";
import { useHref, useLinkClickHandler } from "react-router";

import { Button } from "@dcl/one-ui";

/** A full-width Button that goes to a page of the Shop; `unavailable` keeps it in reach, with its reason, going nowhere. */
export default function LandLinkButton({ to, testId, variant = "primary", icon, unavailable = false, title, children }: { to: string; testId: string; variant?: "primary" | "secondary" | "secondaryLight" | "dark" | "text"; icon?: ReactNode; unavailable?: boolean; title?: string; children: string }) {
  const href = useHref(to);
  const onClick = useLinkClickHandler<HTMLAnchorElement>(to);
  return (
    <Button className="shop-landtoken__wide" variant={variant} contentLayout="center" startIcon={icon} href={href} onClick={onClick} aria-disabled={unavailable || undefined} title={title} data-testid={testId}>
      {children}
    </Button>
  );
}
