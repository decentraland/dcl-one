import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";

import { claimWalletCookieOnUse, resyncWalletCookie } from "@/data/lib/auth/session";
import { installValidationReporter } from "@/data/lib/catalyst/validate-reporter";
import { adoptExplorerHost } from "@/features/components/chrome/explorer-host";

installValidationReporter();
// Framed by the Explorer's Create panel: sign as the Explorer account from the first render. Elsewhere the wallet
// cookie follows this site's own session, and a page rendered for another wallet reloads as this session's.
const framed = adoptExplorerHost(window) !== null;
if (!framed) claimWalletCookieOnUse(window);

if (!framed && resyncWalletCookie()) {
  window.location.reload();
} else {
  startTransition(() => {
    hydrateRoot(
      document,
      <StrictMode>
        <HydratedRouter />
      </StrictMode>,
    );
  });
}
