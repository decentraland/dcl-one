/** Leaves the root's userId out of page views while a sign-out runs, until the verified-wallet cookie is cleared. Browser state for this document only. */
let dropped = false;

export function dropTrackedUser(): void {
  dropped = true;
}

export function restoreTrackedUser(): void {
  dropped = false;
}

export function trackedUserDropped(): boolean {
  return dropped;
}
