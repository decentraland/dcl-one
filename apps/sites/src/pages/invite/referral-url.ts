/**
 * An invite's link. By default the sign-in, with the referrer on it and on its redirect to the download, so a visitor
 * the sign-in sends straight on still downloads with it. With the `dapps-invite-direct-download` rollout on a desktop,
 * the download itself, whose installer carries the referrer.
 */
export function referralUrl(referrer: string, { directDownload = false }: { directDownload?: boolean } = {}): string {
  const download = referrer ? `/download?${new URLSearchParams({ referrer })}` : "/download";
  if (directDownload) return download;
  return `/auth/login?${new URLSearchParams({ ...(referrer && { referrer }), redirectTo: download })}`;
}
