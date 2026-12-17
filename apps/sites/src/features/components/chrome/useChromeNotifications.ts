import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  chromeNotificationsQuery,
  type ChromeNotificationsFetcher,
} from "@/data/lib/chrome";

export function useChromeNotifications(
  account: string | null,
  fetcher?: ChromeNotificationsFetcher,
  markRead?: (ids: string[]) => Promise<void>,
) {
  const client = useQueryClient();
  const options = chromeNotificationsQuery(account, fetcher);
  const inbox = useQuery({
    ...options,
    enabled: !!account && !!fetcher,
    staleTime: 30_000,
    refetchInterval: 60_000,
    // Returning from another tab can follow a wallet action even if the last poll was recent.
    refetchOnWindowFocus: "always",
  });
  const read = useMutation({
    mutationKey: [...options.queryKey, "read"],
    // Never queue a signed write for a later connection with a different wallet.
    networkMode: "always",
    mutationFn: async (ids: string[]) => {
      if (!account || !markRead) throw new Error("Notifications are unavailable.");
      await markRead(ids);
    },
    retry: false,
    onSuccess: async (_, ids) => {
      // A GET started before the PUT can still report these rows as unread.
      const { queryKey } = options;
      const refreshing = client.isFetching({ queryKey }) > 0;
      if (refreshing) await client.cancelQueries({ queryKey });
      const confirmed = new Set(ids);
      client.setQueryData(queryKey, (rows) =>
        rows?.map((row) => confirmed.has(row.id) ? { ...row, read: true } : row),
      );
      if (refreshing) void client.invalidateQueries({ queryKey });
    },
  });
  return { inbox, read };
}
