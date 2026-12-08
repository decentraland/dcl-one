import { isRouteErrorResponse } from "react-router";
import { ZodError } from "zod";

import { CatalystError } from "@/data/lib/catalyst/client";

export type ProfileErrorReason = "not-found" | "unavailable";

export class ProfileRouteError extends Error {
  readonly reason: ProfileErrorReason;
  readonly address: string;
  constructor(reason: ProfileErrorReason, address: string) {
    super(reason === "not-found" ? `No profile can exist at ${address}` : "The profile is unavailable");
    this.name = "ProfileRouteError";
    this.reason = reason;
    this.address = address;
  }
}

/**
 * The profile read failures the route's boundary shows: node errors (`CatalystError`, network included) and replies that do not parse.
 * Any other error is a bug and becomes a 500 through the root boundary.
 */
export function isRouteFatal(error: unknown): boolean {
  return error instanceof CatalystError || error instanceof ZodError;
}

export function isProfileError(error: unknown): boolean {
  return error instanceof ProfileRouteError || isRouteErrorResponse(error) || isRouteFatal(error);
}

export function profileErrorReason(error: unknown): ProfileErrorReason {
  if (error instanceof ProfileRouteError) return error.reason;
  if (isRouteErrorResponse(error)) {
    const reason = (error.data as { reason?: ProfileErrorReason } | null)?.reason;
    return reason ?? (error.status === 404 ? "not-found" : "unavailable");
  }
  // Not found means only an address that cannot be a wallet; a node error is `unavailable`, on a client navigation too.
  return "unavailable";
}

export function profileErrorAddress(error: unknown): string | undefined {
  if (error instanceof ProfileRouteError) return error.address;
  if (isRouteErrorResponse(error)) return (error.data as { address?: string } | null)?.address;
  return undefined;
}
