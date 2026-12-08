import { isRouteErrorResponse } from "react-router";

import { CatalystError } from "@/data/lib/catalyst/client";
import { CommunityNotFoundError } from "@/data/lib/catalyst/social/community-detail";

export type CommunityErrorReason = "not-found" | "unavailable";

export function isRouteFatal(error: unknown): boolean {
  return error instanceof CommunityNotFoundError || error instanceof CatalystError;
}

export function isCommunityError(error: unknown): boolean {
  return isRouteErrorResponse(error) || isRouteFatal(error);
}

export function communityErrorReason(error: unknown): CommunityErrorReason {
  if (error instanceof CommunityNotFoundError) return "not-found";
  if (isRouteErrorResponse(error)) return error.status === 404 ? "not-found" : "unavailable";
  return "unavailable";
}
