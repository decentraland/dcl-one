import { adminCopy, adminPageStyles, Busy, Notice, Button } from "@dcl/one-ui";
import type { ReactNode } from "react";
import { Navigate } from "react-router";

import { openSignIn } from "../../components/auth/signin-store";
import { useSignInRequired } from "../../components/auth/useSignInRequired";
import type { EventAdminAccess } from "./useEventAdmin";

export function AdminAccessGate({ access, allowed, children }: { access: EventAdminAccess; allowed: boolean; children: ReactNode }) {
  useSignInRequired(true, Boolean(access.identity));
  if (!access.identity) {
    return (
      <div className={adminPageStyles.status}>
        <p>Sign in to continue.</p>
        <Button size="lg" onClick={() => openSignIn()}>Sign in</Button>
      </div>
    );
  }
  if (access.loading) return <Busy layout="page">{adminCopy.pending.loading}</Busy>;
  if (access.error) {
    return (
      <div className={adminPageStyles.status}>
        <Notice tone="error">{access.error.message}</Notice>
        <Button size="lg" variant="secondary" onClick={access.retry}>{adminCopy.pending.retry}</Button>
      </div>
    );
  }
  if (!allowed) return <Navigate to="/events" replace />;
  return <>{children}</>;
}
