import { skipToken, useQuery } from "@tanstack/react-query";

import { useAuth } from "@/data/lib/auth/context";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { CatalystError } from "@/data/lib/catalyst/client";
import { eventAccessQuery, eventAdminKeys } from "@/data/lib/catalyst/places/event-management";

export type EventAdminAccess = {
  identity: AuthIdentity | null;
  loading: boolean;
  error: Error | null;
  retry: () => void;
  permissions: readonly string[];
  isAdmin: boolean;
  /** Approving any event: another creator's only together with `canEditAny`, as the API requires. */
  canApproveAny: boolean;
  canApproveOwn: boolean;
  canEditAny: boolean;
  canSeePending: boolean;
  canManageUsers: boolean;
};

const NONE: readonly string[] = [];

export function useEventAdmin(): EventAdminAccess {
  const auth = useAuth();
  const identity = auth.isConnected ? auth.identity : null;
  const query = useQuery(
    identity
      ? eventAccessQuery(identity)
      : { queryKey: eventAdminKeys.access("anonymous"), queryFn: skipToken },
  );
  // A refused read means the account administers nothing; it is not a failure to retry.
  const refused = query.error instanceof CatalystError && (query.error.status === 401 || query.error.status === 403);
  const permissions = query.data?.profile.permissions ?? NONE;
  const has = (permission: string) => permissions.includes(permission);
  const canApproveAny = has("approve_any_event");
  const canApproveOwn = has("approve_own_event");
  const canEditAny = has("edit_any_event");
  return {
    identity,
    loading: Boolean(identity) && query.isPending && !refused,
    error: query.error && !refused && !query.data ? query.error : null,
    retry: () => void query.refetch(),
    permissions,
    isAdmin: permissions.length > 0,
    canApproveAny,
    canApproveOwn,
    canEditAny,
    canSeePending: canApproveAny || canApproveOwn || canEditAny,
    canManageUsers: has("edit_any_profile"),
  };
}
