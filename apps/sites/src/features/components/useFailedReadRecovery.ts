import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";

const failedWithoutData = ({ state }: { state: { status: string; data: unknown } }) =>
  state.status === "error" && state.data === undefined;

export function useFailedReadRecovery(queryKey: QueryKey): () => Promise<void> {
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const key = JSON.stringify(queryKey);
  useEffect(
    () => () => {
      void client.resetQueries({
        queryKey: JSON.parse(key) as QueryKey,
        exact: true,
        type: "inactive",
        predicate: (query) => failedWithoutData(query) && query.state.fetchStatus === "idle",
      });
    },
    [client, key],
  );
  return async () => {
    await client.resetQueries({ queryKey, exact: true, predicate: failedWithoutData });
    void navigate(`${location.pathname}${location.search}`, { replace: true });
  };
}
