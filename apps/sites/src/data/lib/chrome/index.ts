import { queryOptions } from "@tanstack/react-query";
import { parseNotificationsLoose } from "@web-core/notifications/notificationsView";

export const NOTIFICATION_PAGE_LIMIT = 50;

export type ChromeNotificationsFetcher = (
  signal?: AbortSignal,
) => Promise<unknown>;

export const chromeKeys = {
  notifications: (account: string | null) =>
    [
      "private",
      account?.toLowerCase() ?? null,
      "chrome",
      "notifications",
    ] as const,
};

export function chromeNotificationsQuery(
  account: string | null,
  fetcher?: ChromeNotificationsFetcher,
) {
  return queryOptions({
    queryKey: chromeKeys.notifications(account),
    queryFn: async ({ signal }) => {
      if (!account || !fetcher)
        throw new Error("Notifications are unavailable.");
      const response = await fetcher(signal);
      const items = response && typeof response === "object" && "notifications" in response
        ? response.notifications
        : response;
      if (!Array.isArray(items)) throw new Error("Invalid notification list.");
      const rows = parseNotificationsLoose(items);
      if (items.length && !rows.length) throw new Error("Invalid notifications.");
      return rows;
    },
    retry: false,
  });
}
