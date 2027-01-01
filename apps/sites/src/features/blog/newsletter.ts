import { track } from "@/core/lib/telemetry/track";

/** The blog's `Subscribe Newsletter`: a reader subscribed from a blog page's footer. The address is never sent. */
export function trackBlogNewsletterSubscribed(sid: string): void {
  track("Subscribe Newsletter", {}, { sid, legacy: true });
}
