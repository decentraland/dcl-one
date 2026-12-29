import { useState } from "react";
import type { UseInfiniteQueryResult } from "@tanstack/react-query";

type Read = Pick<UseInfiniteQueryResult, "dataUpdatedAt" | "failureReason" | "fetchStatus" | "isRefetchError">;

/**
 * Whether the last refresh of the pages shown failed. It stays true while they are read again, until a read succeeds. The query's
 * own flags do not tell: once a refresh starts after a failed next page, that failure reads as the refresh's.
 */
export function useRefreshFailed({ dataUpdatedAt, failureReason, fetchStatus, isRefetchError }: Read): boolean {
  // The time of the read whose refresh failed: another list has its own.
  const [failedOver, setFailedOver] = useState<number | null>(null);
  let next = failedOver;
  // Only a read that ended says so. A change made to the rows by hand clears the error and leaves its reason.
  if (fetchStatus === "idle") next = isRefetchError ? dataUpdatedAt : failureReason ? failedOver : null;
  if (next !== failedOver) setFailedOver(next);
  return next === dataUpdatedAt;
}
