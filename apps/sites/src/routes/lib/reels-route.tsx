import { useEffect } from "react";
import { isRouteErrorResponse, useRevalidator, useRouteError } from "react-router";

import { ReelsEmpty, ReelsPage } from "@dcl/one-ui";

import { reportCaughtError } from "@/core/lib/error-reports";

export const REELS_TITLE = "Decentraland Reels";

export function ReelErrorBoundary({ missing = "photo" }: { missing?: "photo" | "invalid-gallery" }) {
  const error = useRouteError();
  const revalidator = useRevalidator();
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  // This screen takes every failure, so a route's own response is a page and any other error is reported.
  useEffect(() => reportCaughtError(error), [error]);
  return (
    <ReelsPage title={REELS_TITLE}>
      <ReelsEmpty reason={notFound ? missing : "unavailable"} onRetry={notFound ? undefined : revalidator.revalidate} />
    </ReelsPage>
  );
}
