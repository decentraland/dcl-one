import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";

import { claimWalletCookieOnUse, resyncWalletCookie } from "@/data/lib/auth/session";
import { installValidationReporter } from "@/data/lib/catalyst/validate-reporter";

installValidationReporter();
claimWalletCookieOnUse(window);

if (resyncWalletCookie()) {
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
